import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { parseArgs } from "node:util";
import { loadCatalog, type Provider, stale } from "./catalog.ts";
import { type Config, ConfigError, loadConfig, loadKeys } from "./config.ts";
import { Quota } from "./quota.ts";
import { plan } from "./router.ts";
import { start } from "./server.ts";
import * as state from "./state.ts";
import * as usage from "./usage.ts";

export interface Io {
  out(text: string): void;
  err(text: string): void;
}

const OPTIONS = {
  port: { type: "string" },
  model: { type: "string" },
  tools: { type: "boolean" },
  vision: { type: "boolean" },
  tokens: { type: "string" },
  file: { type: "string" },
  help: { type: "boolean", short: "h" },
} as const;

export const help = (): string =>
  [
    "Usage: free-llm-proxy <command>",
    "",
    "  serve [--port N]                  OpenAI-compatible endpoint on 127.0.0.1 over your free-tier keys",
    "  doctor                            test every configured key: status, latency, limits, data use",
    "  explain [--model auto:tools] [--tokens N] [--tools] [--vision] [--file body.json]",
    "                                    print the routing decision without calling anyone",
    "  usage                             requests and tokens per (provider, model)",
    "  catalog check                     validate the catalog and flag entries that were never verified or are over 90 days old",
    "",
    "Keys: environment variables (GROQ_API_KEY, ...) or ~/.config/free-llm-proxy/keys.env (chmod 600). Optional PROXY_TOKEN protects the endpoint.",
    "Exit codes: 0 ok, 1 a key failed (doctor), 2 usage, 3 no provider keys, 4 port in use",
  ].join("\n");

export async function main(
  argv: string[],
  io: Io,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl?: typeof fetch,
): Promise<number> {
  let parsed: ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>>;
  try {
    parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, strict: true });
  } catch (error) {
    io.err(`error: ${(error as Error).message}`);
    return 2;
  }
  const { values: v, positionals } = parsed;
  const [cmd, sub] = positionals;
  if (v.help || !cmd) {
    io.out(help());
    return cmd || v.help ? 0 : 2;
  }
  let catalog: Provider[];
  let cfg: Config;
  try {
    catalog = loadCatalog();
    cfg = loadConfig();
  } catch (error) {
    io.err(`error: ${(error as Error).message}`);
    return 2;
  }
  if (cmd === "catalog") {
    if (sub !== "check") {
      io.err("usage: free-llm-proxy catalog check");
      return 2;
    }
    const bad = stale(catalog);
    io.out(
      `${catalog.length} providers, ${catalog.reduce((n, p) => n + p.models.length, 0)} models: schema ok`,
    );
    for (const b of bad) io.out(`  ${b.id}: ${b.why}`);
    return bad.length ? 1 : 0;
  }
  if (cmd === "usage") {
    const rows = usage.summarize();
    io.out(
      rows.length
        ? [
            "provider      model                                  requests  errors  prompt  completion",
            ...rows.map(
              (r) =>
                `${r.provider.padEnd(13)} ${r.model.padEnd(38)} ${String(r.requests).padStart(8)} ${String(r.errors).padStart(7)} ${String(r.prompt).padStart(7)} ${String(r.completion).padStart(11)}`,
            ),
          ].join("\n")
        : "no requests yet",
    );
    return 0;
  }
  const { keys, warnings } = loadKeys(undefined, env);
  for (const w of warnings) io.err(`warning: ${w}`);
  const have = catalog.filter((p) => keys[p.key_env]);
  const quota = new Quota(catalog, cfg.caps);
  const saved = state.load();
  if (saved) quota.restore(saved.quota);
  if (cmd === "explain") {
    let body: Record<string, unknown> = {};
    if (v.file) body = JSON.parse(readFileSync(v.file, "utf8")) as Record<string, unknown>;
    const name = v.model ?? (typeof body.model === "string" ? body.model : "auto");
    const d = plan(
      name,
      {
        tools: v.tools ?? Array.isArray(body.tools),
        vision: v.vision ?? false,
        estTokens: v.tokens
          ? Number(v.tokens)
          : Math.ceil(JSON.stringify(body.messages ?? "").length / 4) + 512,
      },
      catalog,
      keys,
      cfg,
      quota,
    );
    io.out(
      d.candidates.length
        ? `would try, in order:\n${d.candidates.map((c, i) => `  ${i + 1}. ${c.provider.id}/${c.model.id}`).join("\n")}`
        : "no candidate is available",
    );
    for (const s of d.skipped) io.out(`  skipped: ${s}`);
    if (!d.candidates.length && d.waitMs !== null) io.out(`next free slot in ${Math.ceil(d.waitMs / 1000)}s`);
    return 0;
  }
  if (cmd === "doctor") {
    if (have.length === 0) {
      io.err(`no provider keys found. Set one of: ${catalog.map((p) => p.key_env).join(", ")}`);
      return 3;
    }
    io.out("provider      model                                  status  latency_ms  data_use    checked");
    let failed = false;
    const f = fetchImpl ?? fetch;
    for (const p of have) {
      const m = p.models[0];
      if (!m) continue;
      const t0 = Date.now();
      let status = "ok";
      try {
        const r = await f(`${p.base_url.replace(/\/+$/, "")}/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${keys[p.key_env]}` },
          body: JSON.stringify({
            model: m.id,
            messages: [{ role: "user", content: "Reply with: ok" }],
            max_tokens: 5,
          }),
          signal: AbortSignal.timeout(30_000),
        });
        if (!r.ok) {
          status = r.status === 401 || r.status === 403 ? "AUTH FAILED" : `HTTP ${r.status}`;
          if (r.status === 401 || r.status === 403) failed = true;
        }
        await r.body?.cancel().catch(() => undefined);
      } catch (error) {
        status = `unreachable (${(error as Error).message.slice(0, 30)})`;
      }
      io.out(
        `${p.id.padEnd(13)} ${m.id.slice(0, 38).padEnd(38)} ${status.padEnd(7)} ${String(Date.now() - t0).padStart(10)}  ${p.data_use.padEnd(11)} ${p.checked ?? "unverified"}`,
      );
    }
    return failed ? 1 : 0;
  }
  if (cmd === "serve") {
    if (have.length === 0) {
      io.err(`no provider keys found. Set one of: ${catalog.map((p) => p.key_env).join(", ")}`);
      return 3;
    }
    const urls = Object.fromEntries(catalog.map((p) => [p.id, p.base_url]));
    for (const c of state.changedUrls(saved?.catalogUrls, urls))
      io.err(`notice: base_url changed since the last run, your key will be sent to the new address: ${c}`);
    const port = v.port !== undefined ? Number(v.port) : cfg.port;
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      io.err("error: --port must be 0-65535");
      return 2;
    }
    try {
      const server = await start(
        {
          catalog,
          keys,
          cfg,
          quota,
          token: env.PROXY_TOKEN,
          fetchImpl,
          onChange: () => state.save(quota, urls),
        },
        port,
      );
      io.out(
        `free-llm-proxy on http://127.0.0.1:${(server.address() as AddressInfo).port}/v1  (${have.map((p) => p.id).join(", ")})${env.PROXY_TOKEN ? " [PROXY_TOKEN required]" : ""}`,
      );
      state.save(quota, urls);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EADDRINUSE") {
        io.err(`error: port ${port} is in use; try --port ${port + 1}`);
        return 4;
      }
      throw error;
    }
    await new Promise<void>(() => undefined);
    return 0;
  }
  io.err(`error: unknown command "${cmd}". Run free-llm-proxy --help`);
  return 2;
}

export { ConfigError };
