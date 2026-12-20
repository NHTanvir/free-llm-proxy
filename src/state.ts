import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stateDir } from "./config.ts";
import type { Quota } from "./quota.ts";

export interface Saved {
  quota: ReturnType<Quota["snapshot"]>;
  catalogUrls: Record<string, string>;
}

/** Day counters and cooldowns survive a restart. The file never holds keys or prompts. */
export function save(q: Quota, urls: Record<string, string>, dir = stateDir()): void {
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `state.json.${process.pid}.tmp`);
  writeFileSync(tmp, JSON.stringify({ quota: q.snapshot(), catalogUrls: urls } satisfies Saved));
  renameSync(tmp, join(dir, "state.json"));
}

export function load(dir = stateDir()): Saved | null {
  const f = join(dir, "state.json");
  if (!existsSync(f)) return null;
  try {
    return JSON.parse(readFileSync(f, "utf8")) as Saved;
  } catch {
    return null;
  }
}

/** Providers whose base_url differs from the last run: keys are sent there, so you are told. */
export function changedUrls(prev: Record<string, string> | undefined, now: Record<string, string>): string[] {
  if (!prev) return [];
  return Object.keys(now)
    .filter((k) => k in prev && prev[k] !== now[k])
    .map((k) => `${k}: ${prev[k]} -> ${now[k]}`);
}
