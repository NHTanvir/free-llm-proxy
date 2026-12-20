import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { stateDir } from "./config.ts";

export interface UsageRow {
  ts: number;
  provider: string;
  model: string;
  prompt: number;
  completion: number;
  status: number;
  ms: number;
  estimated: boolean;
}

/** One JSON line per request: who served it and how many tokens. Never the prompt, never a key. */
export function log(row: UsageRow, dir = stateDir()): void {
  mkdirSync(dir, { recursive: true });
  appendFileSync(join(dir, "usage.jsonl"), `${JSON.stringify(row)}\n`);
}

export interface Summary {
  provider: string;
  model: string;
  requests: number;
  errors: number;
  prompt: number;
  completion: number;
}

/** Totals keyed by (provider, model), so two endpoints serving the same model id never merge. */
export function summarize(dir = stateDir()): Summary[] {
  const f = join(dir, "usage.jsonl");
  if (!existsSync(f)) return [];
  const map = new Map<string, Summary>();
  for (const line of readFileSync(f, "utf8").split("\n").filter(Boolean)) {
    const r = JSON.parse(line) as UsageRow;
    const k = `${r.provider}\0${r.model}`;
    const s = map.get(k) ?? {
      provider: r.provider,
      model: r.model,
      requests: 0,
      errors: 0,
      prompt: 0,
      completion: 0,
    };
    s.requests++;
    if (r.status >= 400) s.errors++;
    s.prompt += r.prompt;
    s.completion += r.completion;
    map.set(k, s);
  }
  return [...map.values()].sort(
    (a, b) => a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model),
  );
}

/** Token counts from an OpenAI-style usage object, found in a JSON body or the last SSE events. */
export function tokensFrom(text: string): { prompt: number; completion: number } | null {
  const pick = (u: unknown): { prompt: number; completion: number } | null => {
    const x = u as { prompt_tokens?: number; completion_tokens?: number } | undefined;
    return x && typeof x.prompt_tokens === "number"
      ? { prompt: x.prompt_tokens, completion: x.completion_tokens ?? 0 }
      : null;
  };
  try {
    return pick((JSON.parse(text) as { usage?: unknown }).usage);
  } catch {
    // an SSE stream: look at the data lines from the end
  }
  for (const line of text.split("\n").reverse()) {
    if (!line.startsWith("data:") || line.includes("[DONE]")) continue;
    try {
      const t = pick((JSON.parse(line.slice(5)) as { usage?: unknown }).usage);
      if (t) return t;
    } catch {
      // partial line
    }
  }
  return null;
}
