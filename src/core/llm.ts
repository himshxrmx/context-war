// Model provider switch. Two paths, both through Anthropic's SDKs:
//   - Amazon Bedrock (default when no ANTHROPIC_API_KEY): auth via the AWS IAM
//     role / local AWS credentials, so no secret lives in the code or repo.
//   - Claude API: set ANTHROPIC_API_KEY (bills the Anthropic Console org).
// Pick explicitly with LLM_PROVIDER=bedrock|anthropic.

import Anthropic from "@anthropic-ai/sdk";
import { AnthropicBedrock } from "@anthropic-ai/bedrock-sdk";
import { BedrockRuntimeClient, ConverseCommand } from "@aws-sdk/client-bedrock-runtime";

export interface LlmResult {
  text: string;
  model: string;
  provider: string;
  usage?: { input_tokens: number; output_tokens: number };
  stopReason?: string | null;
}

// "nova" = Amazon's own Bedrock models via the Converse API (stopgap: works on an
// AWS account whose Marketplace subscription for Claude is blocked).
const provider = (process.env.LLM_PROVIDER || (process.env.ANTHROPIC_API_KEY ? "anthropic" : "nova")).toLowerCase();

const BEDROCK_MODEL = process.env.BEDROCK_MODEL || "us.anthropic.claude-haiku-4-5-20251001-v1:0";
const NOVA_MODEL = process.env.NOVA_MODEL || "us.amazon.nova-pro-v1:0";
const REGION = process.env.BEDROCK_REGION || process.env.AWS_REGION || "us-east-1";
const ANTHROPIC_MODEL = process.env.ANTHROPIC_MODEL || "claude-opus-5-5";
// Thinking budget for pre-4.6 models (Haiku 4.5). 0 disables thinking.
const THINKING_BUDGET = Number(process.env.THINKING_BUDGET ?? 3000);
const EFFORT = process.env.EFFORT || "low";
const TIMEOUT_MS = Number(process.env.LLM_TIMEOUT_MS ?? 45000);

let client: Anthropic | AnthropicBedrock | null = null;
function getClient() {
  if (client) return client;
  client =
    provider === "anthropic"
      ? new Anthropic({ timeout: TIMEOUT_MS, maxRetries: 0 })
      : new AnthropicBedrock({ awsRegion: REGION, timeout: TIMEOUT_MS, maxRetries: 0 });
  return client;
}

let nova: BedrockRuntimeClient | null = null;

export function modelInfo() {
  return { provider, model: provider === "anthropic" ? ANTHROPIC_MODEL : provider === "nova" ? NOVA_MODEL : BEDROCK_MODEL };
}

async function completeNova(system: string, user: string, signal?: AbortSignal): Promise<LlmResult> {
  nova ??= new BedrockRuntimeClient({ region: REGION, maxAttempts: 1 });
  const out = await nova.send(
    new ConverseCommand({
      modelId: NOVA_MODEL,
      system: [{ text: system }],
      messages: [{ role: "user", content: [{ text: user }] }],
      inferenceConfig: { maxTokens: 6000, temperature: 0 },
    }),
    { abortSignal: signal },
  );
  const text = (out.output?.message?.content ?? []).map((b) => b.text ?? "").join("\n");
  return {
    text,
    model: NOVA_MODEL,
    provider,
    usage: { input_tokens: out.usage?.inputTokens ?? 0, output_tokens: out.usage?.outputTokens ?? 0 },
    stopReason: out.stopReason ?? null,
  };
}

function isLegacyThinkingModel(model: string) {
  // Models before 4.6 take thinking.budget_tokens; newer ones use adaptive thinking + effort.
  return /haiku-4-5|sonnet-4-5|opus-4-5|opus-4-1|sonnet-4-|opus-4-2|3-7/.test(model) && !/4-6/.test(model);
}

export async function complete(system: string, user: string, signal?: AbortSignal): Promise<LlmResult> {
  if (provider === "nova") return completeNova(system, user, signal);
  const c = getClient();
  const model = modelInfo().model;
  const legacy = isLegacyThinkingModel(model);

  const params: Record<string, unknown> = {
    model,
    max_tokens: legacy ? Math.max(8000, THINKING_BUDGET + 6000) : 16000,
    system,
    messages: [{ role: "user", content: user }],
  };
  if (legacy) {
    if (THINKING_BUDGET >= 1024) params.thinking = { type: "enabled", budget_tokens: THINKING_BUDGET };
  } else {
    params.thinking = { type: "adaptive" };
    params.output_config = { effort: EFFORT };
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const msg = await (c.messages as any).create(params, { signal });
  if (msg.stop_reason === "refusal") throw new Error("model refused");
  const text = (msg.content as Array<{ type: string; text?: string }>)
    .filter((b) => b.type === "text")
    .map((b) => b.text ?? "")
    .join("\n");
  return { text, model, provider, usage: msg.usage, stopReason: msg.stop_reason };
}

/** Pull the last balanced JSON object out of a model reply. */
export function extractJson(text: string): unknown {
  const fenced = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)].map((m) => m[1]);
  const candidates = fenced.length ? fenced.reverse() : [];
  // fall back to scanning for balanced braces from each '{'
  for (let i = text.lastIndexOf("{"); i >= 0; i = text.lastIndexOf("{", i - 1)) {
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let j = i; j < text.length; j++) {
      const ch = text[j];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === "\\") esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        if (depth === 0) {
          candidates.push(text.slice(i, j + 1));
          break;
        }
      }
    }
    if (i === 0) break;
  }
  // prefer the largest parseable candidate (the full analysis object)
  const parsed = candidates
    .map((s) => {
      try {
        return { s, v: JSON.parse(s) };
      } catch {
        return null;
      }
    })
    .filter(Boolean) as Array<{ s: string; v: unknown }>;
  parsed.sort((a, b) => b.s.length - a.s.length);
  if (!parsed.length) throw new Error("no JSON in model output");
  return parsed[0].v;
}
