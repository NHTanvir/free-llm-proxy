import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Limits } from "./catalog.ts";

export const configDir = (): string =>
  process.env.FLP_CONFIG ?? join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "free-llm-proxy");
export const stateDir = (): string =>
  process.env.FLP_STATE ??
  join(process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state"), "free-llm-proxy");

export interface Config {
  chain: string[];
  caps: Record<string, Limits>;
  exclude_data_use: string[];
  port: number;
}

export class ConfigError extends Error {}

export function loadConfig(dir = configDir()): Config {
  const f = join(dir, "config.json");
  const cfg: Config = { chain: ["*/*"], caps: {}, exclude_data_use: [], port: 8787 };
  if (!existsSync(f)) return cfg;
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(readFileSync(f, "utf8")) as Record<string, unknown>;
  } catch (error) {
    throw new ConfigError(`${f} is not valid JSON (${(error as Error).message})`);
  }
  for (const k of Object.keys(raw))
    if (!["chain", "caps", "exclude_data_use", "port"].includes(k))
      throw new ConfigError(`${f}: unknown key "${k}"`);
  if (raw.chain !== undefined) {
    if (!Array.isArray(raw.chain) || !raw.chain.every((c) => typeof c === "string"))
      throw new ConfigError(`${f}: chain must be a list of "provider/model" patterns`);
    cfg.chain = raw.chain as string[];
  }
  if (raw.caps !== undefined) cfg.caps = raw.caps as Record<string, Limits>;
  if (Array.isArray(raw.exclude_data_use)) cfg.exclude_data_use = raw.exclude_data_use.map(String);
  if (raw.port !== undefined) {
    if (!Number.isInteger(raw.port) || (raw.port as number) < 0 || (raw.port as number) > 65535)
      throw new ConfigError(`${f}: port must be 0-65535`);
    cfg.port = raw.port as number;
  }
  return cfg;
}

/** Keys come from the environment, then from keys.env (KEY=value lines). A keys file other users can read is reported. */
export function loadKeys(
  dir = configDir(),
  env: NodeJS.ProcessEnv = process.env,
): { keys: Record<string, string>; warnings: string[] } {
  const keys: Record<string, string> = {};
  const warnings: string[] = [];
  const f = join(dir, "keys.env");
  if (existsSync(f)) {
    if (process.platform !== "win32" && (statSync(f).mode & 0o077) !== 0)
      warnings.push(`${f} can be read by other users; run: chmod 600 ${f}`);
    for (const line of readFileSync(f, "utf8").split(/\r?\n/)) {
      const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
      if (m && !line.trim().startsWith("#"))
        keys[m[1] as string] = (m[2] as string).replace(/^["']|["']$/g, "");
    }
  }
  for (const [k, v] of Object.entries(env)) if (v) keys[k] = v;
  return { keys, warnings };
}
