/**
 * @memtrace/vercel-ai: withMemTrace() wrapper for Vercel AI SDK models.
 *
 * PRD 4.5 spec:
 *   withMemTrace(model, opts) wraps a model call, logging:
 *     - observation entry: the prompt/messages passed in
 *     - decision entry:    the completion text returned
 *   Optional recallContext (P1, requires MemWal): injects recall results as
 *   a system message before the prompt. Currently a no-op stub since MemWal
 *   requires mainnet SUI (see KNOWN-RPC-ISSUES.md #5).
 *
 * Usage (mirrors MemWal's withMemWal shape):
 *
 *   const wrappedModel = withMemTrace(modelConfig, {
 *     trace,                 // MemTrace instance
 *     recallContext: false,  // P1: not yet implemented
 *   });
 *   const result = await wrappedModel.generate(messages);
 *
 * The model config follows the OpenAI-compatible API used by OpenRouter,
 * which is the standard proxy per the global CLAUDE.md mandate.
 *
 * This adapter is designed to work with the AI SDK v2 (ai@2.x) OpenAI-
 * compatible streaming pattern, but also exposes a plain async generate()
 * method that works without the streaming infrastructure.
 */

import type { MemTrace } from "@memtrace/core";

// ─── Types ────────────────────────────────────────────────────────────────────

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface ModelConfig {
  /**
   * Model string in OpenRouter format: "provider/model-name"
   * e.g. "anthropic/claude-sonnet-4", "openai/gpt-4o", "meta-llama/llama-3.3-70b-instruct"
   */
  model: string;
  /**
   * Base URL for the OpenAI-compatible API.
   * Defaults to OpenRouter: https://openrouter.ai/api/v1
   */
  baseUrl?: string;
  /** API key. Required unless baseUrl is a local endpoint. */
  apiKey?: string;
  /** Temperature (0-1). Default 0.7. */
  temperature?: number;
  /** Max tokens. Default 1024. */
  maxTokens?: number;
  /** Optional app title sent to OpenRouter for rankings. */
  appTitle?: string;
}

export interface WithMemTraceOptions {
  /** The active MemTrace session to append entries to. */
  trace: MemTrace;
  /**
   * If true, inject a recall context system message before the prompt.
   * P1: requires MemWal mainnet account. Currently a documented no-op.
   */
  recallContext?: boolean;
  /**
   * Optional recall query. If recallContext=true and this is provided,
   * it is used as the MemWal recall query. Otherwise the last user
   * message content is used.
   */
  recallQuery?: string;
}

export interface GenerateResult {
  /** The full completion text. */
  text: string;
  /** The model that produced the response. */
  model: string;
  /** Usage stats if returned by the API. */
  usage?: {
    promptTokens?: number;
    completionTokens?: number;
    totalTokens?: number;
  };
}

export interface MemTraceWrappedModel {
  /**
   * Generate a completion for the given messages.
   * Logs observation (prompt) and decision (completion) entries to the trace.
   */
  generate(messages: ChatMessage[]): Promise<GenerateResult>;

  /**
   * The underlying model config.
   */
  readonly config: ModelConfig;
}

// ─── Default OpenRouter base URL ──────────────────────────────────────────────

const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";

// ─── withMemTrace ─────────────────────────────────────────────────────────────

/**
 * Wrap a model config with MemTrace observation+decision logging.
 *
 * Every generate() call will:
 * 1. Append an "observation" entry with the prompt messages.
 * 2. Call the OpenAI-compatible API (OpenRouter by default).
 * 3. Append a "decision" entry with the completion text and usage stats.
 * 4. Return the result to the caller.
 *
 * If the API call fails, an "error" entry is appended before re-throwing.
 *
 * @param modelConfig  Model identifier + API config (baseUrl, apiKey, etc.)
 * @param opts         MemTrace session and options
 */
export function withMemTrace(
  modelConfig: ModelConfig,
  opts: WithMemTraceOptions
): MemTraceWrappedModel {
  const baseUrl = modelConfig.baseUrl ?? OPENROUTER_BASE_URL;
  const { trace } = opts;

  async function generate(messages: ChatMessage[]): Promise<GenerateResult> {
    // Step 1: Log the observation (prompt)
    trace.append({
      kind: "observation",
      body: {
        source: "vercel-ai-adapter",
        model: modelConfig.model,
        messages: messages.map((m) => ({
          role: m.role,
          content:
            typeof m.content === "string" && m.content.length > 2000
              ? m.content.slice(0, 2000) + "...[truncated]"
              : m.content,
        })),
        message_count: messages.length,
        temperature: modelConfig.temperature ?? 0.7,
        max_tokens: modelConfig.maxTokens ?? 1024,
      },
    });

    // Step 2: Call the OpenAI-compatible API
    let result: GenerateResult;
    try {
      const requestBody = {
        model: modelConfig.model,
        messages,
        temperature: modelConfig.temperature ?? 0.7,
        max_tokens: modelConfig.maxTokens ?? 1024,
      };

      const headers: Record<string, string> = {
        "Content-Type": "application/json",
      };
      if (modelConfig.apiKey) {
        headers["Authorization"] = `Bearer ${modelConfig.apiKey}`;
      }
      if (modelConfig.appTitle) {
        headers["X-Title"] = modelConfig.appTitle;
      }
      // OpenRouter attribution header
      if (baseUrl.includes("openrouter.ai")) {
        headers["HTTP-Referer"] = "https://github.com/memtrace";
        headers["X-Title"] = modelConfig.appTitle ?? "MemTrace";
      }

      const response = await fetch(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers,
        body: JSON.stringify(requestBody),
      });

      if (!response.ok) {
        const errorText = await response.text();
        throw new Error(
          `[vercel-ai-adapter] API error ${response.status}: ${errorText}`
        );
      }

      const json = (await response.json()) as {
        choices: Array<{
          message: { content: string };
          finish_reason: string;
        }>;
        model: string;
        usage?: {
          prompt_tokens?: number;
          completion_tokens?: number;
          total_tokens?: number;
        };
      };

      const text = json.choices[0]?.message?.content ?? "";
      result = {
        text,
        model: json.model ?? modelConfig.model,
        usage: json.usage
          ? {
              promptTokens: json.usage.prompt_tokens,
              completionTokens: json.usage.completion_tokens,
              totalTokens: json.usage.total_tokens,
            }
          : undefined,
      };
    } catch (err) {
      // Log error entry before re-throwing
      trace.append({
        kind: "error",
        body: {
          source: "vercel-ai-adapter",
          model: modelConfig.model,
          error: String(err),
          phase: "generate",
        },
      });
      throw err;
    }

    // Step 3: Log the decision (completion)
    trace.append({
      kind: "decision",
      body: {
        source: "vercel-ai-adapter",
        model: result.model,
        text:
          result.text.length > 4000
            ? result.text.slice(0, 4000) + "...[truncated]"
            : result.text,
        text_length: result.text.length,
        usage: result.usage ?? null,
      },
    });

    return result;
  }

  return {
    generate,
    config: modelConfig,
  };
}

export { OPENROUTER_BASE_URL };
