import "server-only";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAI } from "@ai-sdk/openai";
import type { LanguageModel } from "ai";
import { getConfig } from "@/lib/config/store";
import { readSecret } from "@/lib/secrets";

/* ---------------------------------------------------------------------------
 * WHICH MODEL ANSWERS: Claude first, OpenAI second, one place.
 *
 * Every assistant that reads, writes or answers in words used to open an
 * OpenAI client of its own, so a deployment with an Anthropic key and an
 * OpenAI account out of credit had a dozen dead assistants and one working
 * Meetings app. Now each asks here for the models it may use, in order, and
 * tries them in turn: `ai.provider` on Admin Console → AI decides which comes
 * first, and the other is the fallback. An assistant keeps its own OpenAI
 * model setting; `ai.anthropicModel` is the one Claude model for all of them.
 *
 * NOT HERE, on purpose: hearing (voice to text), the live voice interview and
 * search embeddings. Anthropic offers none of them, so they stay on OpenAI or
 * Sarvam. Meetings and the Price Desk keep their own provider settings: the
 * Price Desk asks both on purpose, as two independent reviewers.
 *
 * Structured answers on Claude use its native structured output, never a
 * forced tool call (current models refuse one with a 400). The provider
 * package decides that from its own model catalogue and strips the schema
 * keywords Anthropic's decoder rejects; the zod schema still checks the
 * answer afterwards.
 * ------------------------------------------------------------------------- */

export type AiProvider = "anthropic" | "openai";
export const AI_PROVIDER_LABEL: Record<AiProvider, string> = { anthropic: "Claude", openai: "OpenAI" };

type Effort = "minimal" | "low" | "medium" | "high";

export type AiModel = {
  provider: AiProvider;
  /** "anthropic:claude-sonnet-5-5" — what a record stores as who answered. */
  id: string;
  model: LanguageModel;
  /** Safe to pass whichever provider serves: each reads only its own key. */
  providerOptions: { openai: { reasoningEffort: Effort }; anthropic: { effort: "low" | "medium" | "high" } };
};

/**
 * The models this request may use, best first. Empty means no key at all —
 * nothing was sent anywhere.
 */
export async function aiModels(openaiModel: string, opts: { effort?: Effort } = {}): Promise<AiModel[]> {
  const [config, anthropicKey, openaiKey] = await Promise.all([
    getConfig(),
    readSecret("anthropic.apiKey"),
    readSecret("openai.apiKey"),
  ]);
  const effort = opts.effort ?? "low";
  const providerOptions = {
    openai: { reasoningEffort: effort },
    anthropic: { effort: effort === "minimal" ? ("low" as const) : effort },
  };
  const claudeModel = String(config["ai.anthropicModel"] || "claude-sonnet-5-5");
  const out: AiModel[] = [];
  const claude = anthropicKey
    ? { provider: "anthropic" as const, id: `anthropic:${claudeModel}`, model: createAnthropic({ apiKey: anthropicKey })(claudeModel), providerOptions }
    : null;
  const openai = openaiKey
    ? { provider: "openai" as const, id: `openai:${openaiModel}`, model: createOpenAI({ apiKey: openaiKey })(openaiModel), providerOptions }
    : null;
  const order = config["ai.provider"] === "openai" ? [openai, claude] : [claude, openai];
  for (const m of order) if (m) out.push(m);
  return out;
}

/** Whether any model can answer at all. Drives whether an assistant shows. */
export async function aiAvailable(): Promise<boolean> {
  const [a, o] = await Promise.all([readSecret("anthropic.apiKey"), readSecret("openai.apiKey")]);
  return Boolean(a || o);
}

/**
 * Ask each model in turn; the first that answers wins. A refusal (no credit,
 * a revoked key) or a failure moves on to the next, because the person is
 * waiting and does not care whose account answered. Null when none did; the
 * last error is logged under `label`.
 */
export async function firstAnswer<T>(
  label: string,
  models: AiModel[],
  run: (m: AiModel) => Promise<T>,
): Promise<{ value: T; model: AiModel } | null> {
  for (const m of models) {
    try {
      return { value: await run(m), model: m };
    } catch (e) {
      console.error(`${label}: ${AI_PROVIDER_LABEL[m.provider]} failed:`, e instanceof Error ? e.message : e);
    }
  }
  return null;
}
