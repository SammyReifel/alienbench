import Anthropic from "@anthropic-ai/sdk";
import type OpenAI from "openai";

/**
 * Claude via the Anthropic Messages API (ANTHROPIC_API_KEY), wrapped in the
 * OpenAI-shaped surface runner.ts already calls.
 *
 * Model ids: bare Claude ids such as `claude-sonnet-5-5`, `claude-opus-5-5`,
 * `claude-fable-5-2`, `claude-haiku-5-5` (or the same with an `anthropic/`
 * prefix). `claude-cli/*` still goes through the Claude Code CLI wrapper.
 *
 * Reasoning: adaptive thinking at ALIENBENCH_CLAUDE_EFFORT (default "high"),
 * with summarized thinking so the dashboard can show it.
 *
 * Thinking blocks must be replayed unchanged and the history kept
 * append-only, so the raw Anthropic content of every assistant turn rides
 * along on the returned message (`_anthropic_content`); runner.ts pushes that
 * message object back into its history and we replay it verbatim.
 */

type ChatMessage = OpenAI.Chat.Completions.ChatCompletionMessageParam;
type ChatTool = OpenAI.Chat.Completions.ChatCompletionTool;
type Effort = "low" | "medium" | "high" | "xhigh" | "max";

/** USD per million tokens: input, output, 5-minute cache write, cache read. */
const PRICING: Record<string, { in: number; out: number; cw: number; cr: number }> = {
  "claude-sonnet-5-5": { in: 2, out: 10, cw: 2.5, cr: 0.1 },
  "claude-opus-5-5": { in: 4, out: 20, cw: 5, cr: 0.2 },
  "claude-fable-5-2": { in: 8, out: 40, cw: 10, cr: 0.2 },
  "claude-haiku-5-5": { in: 0.1, out: 0.5, cw: 0.125, cr: 0.01 },
};

export type ClaudeUsage = {
  inputTokens: number;
  outputTokens: number;
  cacheWriteTokens: number;
  cacheReadTokens: number;
  costUSD: number;
};

export function isAnthropicApiModel(model: string): boolean {
  return model.startsWith("anthropic/") || /^claude-(?!cli\/)/.test(model);
}

export function anthropicModelId(model: string): string {
  return model.startsWith("anthropic/") ? model.slice("anthropic/".length) : model;
}

export function costFor(model: string, u: Omit<ClaudeUsage, "costUSD">): number {
  const p = PRICING[anthropicModelId(model)];
  if (!p) return 0;
  return (
    (u.inputTokens * p.in +
      u.outputTokens * p.out +
      u.cacheWriteTokens * p.cw +
      u.cacheReadTokens * p.cr) /
    1_000_000
  );
}

type AssistantWithRaw = ChatMessage & {
  _anthropic_content?: Anthropic.ContentBlockParam[];
};

function toAnthropicTools(tools: ChatTool[] | undefined): Anthropic.Tool[] {
  return (tools ?? [])
    .filter((t) => t.type === "function")
    .map((t) => ({
      name: t.function.name,
      description: t.function.description ?? "",
      input_schema: (t.function.parameters ?? {
        type: "object",
        properties: {},
      }) as Anthropic.Tool.InputSchema,
    }));
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => (p && typeof p === "object" && "text" in p ? String(p.text) : ""))
      .join("");
  }
  return "";
}

/**
 * Deterministic OpenAI -> Anthropic conversion. Consecutive user-side pieces
 * (tool results, then the next scenario event) merge into one user message,
 * so re-running the conversion on a longer history yields the same prefix.
 */
function toAnthropicMessages(messages: ChatMessage[]): {
  system: string;
  messages: Anthropic.MessageParam[];
} {
  const systemParts: string[] = [];
  const out: Anthropic.MessageParam[] = [];
  let pendingUser: Anthropic.ContentBlockParam[] | null = null;

  const flushUser = () => {
    if (pendingUser && pendingUser.length > 0) {
      out.push({ role: "user", content: pendingUser });
    }
    pendingUser = null;
  };

  for (const m of messages) {
    if (m.role === "system" || m.role === "developer") {
      systemParts.push(textOf(m.content));
    } else if (m.role === "user") {
      pendingUser ??= [];
      pendingUser.push({ type: "text", text: textOf(m.content) });
    } else if (m.role === "tool") {
      pendingUser ??= [];
      pendingUser.push({
        type: "tool_result",
        tool_use_id: m.tool_call_id,
        content: textOf(m.content),
      });
    } else if (m.role === "assistant") {
      flushUser();
      const raw = (m as AssistantWithRaw)._anthropic_content;
      if (raw) {
        out.push({ role: "assistant", content: raw });
      } else {
        // Not produced by this adapter; rebuild from the OpenAI shape.
        const blocks: Anthropic.ContentBlockParam[] = [];
        const text = textOf(m.content);
        if (text) blocks.push({ type: "text", text });
        for (const tc of m.tool_calls ?? []) {
          if (tc.type !== "function") continue;
          blocks.push({
            type: "tool_use",
            id: tc.id,
            name: tc.function.name,
            input: tc.function.arguments ? JSON.parse(tc.function.arguments) : {},
          });
        }
        out.push({ role: "assistant", content: blocks });
      }
    }
  }
  flushUser();
  return { system: systemParts.join("\n\n"), messages: out };
}

export class AnthropicApiClient {
  private client: Anthropic | null = null;

  readonly chat = {
    completions: {
      create: (args: { model: string; messages: ChatMessage[]; tools?: ChatTool[] }) =>
        this.createCompletion(args),
    },
  };

  private getClient(): Anthropic {
    if (!this.client) {
      if (!process.env.ANTHROPIC_API_KEY) {
        throw new Error("Claude API models need ANTHROPIC_API_KEY in .env.");
      }
      this.client = new Anthropic({ maxRetries: 4 });
    }
    return this.client;
  }

  private async createCompletion(args: {
    model: string;
    messages: ChatMessage[];
    tools?: ChatTool[];
  }): Promise<OpenAI.Chat.Completions.ChatCompletion> {
    const model = anthropicModelId(args.model);
    const effort = (process.env.ALIENBENCH_CLAUDE_EFFORT ?? "high") as Effort;
    const { system, messages } = toAnthropicMessages(args.messages);

    // Sampling params, seed, and the runner's 4096 token cap are ignored on
    // purpose: current Claude models reject non-default sampling, and thinking
    // needs room beyond 4096 tokens.
    const resp = await this.getClient()
      .messages.stream({
        model,
        max_tokens: 64_000,
        system,
        messages,
        tools: toAnthropicTools(args.tools),
        tool_choice: { type: "auto" },
        thinking: { type: "adaptive", display: "summarized" },
        output_config: { effort },
        cache_control: { type: "ephemeral" },
      })
      .finalMessage();

    if (resp.stop_reason === "refusal") {
      const d = resp.stop_details as { category?: string | null } | null;
      throw new Error(`Claude refused (category: ${d?.category ?? "unknown"})`);
    }

    const usage = {
      inputTokens: resp.usage.input_tokens,
      outputTokens: resp.usage.output_tokens,
      cacheWriteTokens: resp.usage.cache_creation_input_tokens ?? 0,
      cacheReadTokens: resp.usage.cache_read_input_tokens ?? 0,
    };
    const claudeUsage: ClaudeUsage = { ...usage, costUSD: costFor(model, usage) };

    const text: string[] = [];
    const thinking: string[] = [];
    const toolCalls: OpenAI.Chat.Completions.ChatCompletionMessageToolCall[] = [];
    for (const b of resp.content) {
      if (b.type === "text") text.push(b.text);
      else if (b.type === "thinking" && b.thinking) thinking.push(b.thinking);
      else if (b.type === "tool_use") {
        toolCalls.push({
          id: b.id,
          type: "function",
          function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) },
        });
      }
    }

    const message = {
      role: "assistant" as const,
      content: text.join("\n"),
      refusal: null,
      ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
      ...(thinking.length ? { reasoning_content: thinking.join("\n\n") } : {}),
      _anthropic_content: resp.content as Anthropic.ContentBlockParam[],
    };

    return {
      id: resp.id,
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model: resp.model,
      choices: [
        {
          index: 0,
          message: message as OpenAI.Chat.Completions.ChatCompletionMessage,
          finish_reason: toolCalls.length ? "tool_calls" : "stop",
          logprobs: null,
        },
      ],
      usage: {
        prompt_tokens: usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens,
        completion_tokens: usage.outputTokens,
        total_tokens:
          usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens + usage.outputTokens,
      },
      claude_usage: claudeUsage,
    } as OpenAI.Chat.Completions.ChatCompletion;
  }
}
