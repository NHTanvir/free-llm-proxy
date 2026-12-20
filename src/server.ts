import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Provider } from "./catalog.ts";
import type { Config } from "./config.ts";
import type { Quota } from "./quota.ts";
import { AUTO, type Candidate, plan } from "./router.ts";
import * as usage from "./usage.ts";

export interface Deps {
  catalog: Provider[];
  keys: Record<string, string>;
  cfg: Config;
  quota: Quota;
  token?: string;
  fetchImpl?: typeof fetch;
  stateDir?: string;
  onChange?: () => void;
}

const MAX_BODY = 8 * 1024 * 1024;
const json = (res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}): void =>
  void res.writeHead(status, { "content-type": "application/json", ...extra }).end(JSON.stringify(body));

const same = (a: string, b: string): boolean =>
  a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

function authorised(req: IncomingMessage, token: string | undefined): boolean {
  if (!token) return true;
  const h = String(req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
  return same(h, token) || same(String(req.headers["x-api-key"] ?? ""), token);
}

const estimate = (body: Record<string, unknown>): number =>
  Math.ceil(JSON.stringify(body.messages ?? "").length / 4) +
  (typeof body.max_tokens === "number" ? body.max_tokens : 512);

function needs(body: Record<string, unknown>): { tools: boolean; vision: boolean; estTokens: number } {
  const msgs = (body.messages as { content?: unknown }[] | undefined) ?? [];
  const vision = msgs.some(
    (m) => Array.isArray(m.content) && m.content.some((p: { type?: string }) => p.type === "image_url"),
  );
  return { tools: Array.isArray(body.tools) && body.tools.length > 0, vision, estTokens: estimate(body) };
}

export function route(d: Deps) {
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = (req.url ?? "/").split("?")[0] as string;
    if (url === "/healthz") return json(res, 200, { ok: true });
    if (!authorised(req, d.token))
      return json(res, 401, {
        error: { message: "missing or wrong proxy token", type: "invalid_request_error" },
      });
    if (url === "/v1/models" && req.method === "GET") {
      const ids = [
        ...AUTO,
        ...d.catalog.filter((p) => d.keys[p.key_env]).flatMap((p) => p.models.map((m) => `${p.id}/${m.id}`)),
      ];
      return json(res, 200, {
        object: "list",
        data: ids.map((id) => ({ id, object: "model", owned_by: "free-llm-proxy" })),
      });
    }
    if (url !== "/v1/chat/completions" || req.method !== "POST")
      return json(res, 404, {
        error: {
          message: "only /v1/chat/completions and /v1/models are served",
          type: "invalid_request_error",
        },
      });
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const c of req) {
      size += (c as Buffer).length;
      if (size > MAX_BODY) return json(res, 413, { error: { message: "request too large" } });
      chunks.push(c as Buffer);
    }
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
    } catch {
      return json(res, 400, { error: { message: "the body must be JSON" } });
    }
    const name = typeof body.model === "string" ? body.model : "auto";
    const decision = plan(name, needs(body), d.catalog, d.keys, d.cfg, d.quota);
    const tried: string[] = [];
    const f = d.fetchImpl ?? fetch;
    for (const c of decision.candidates) {
      const label = `${c.provider.id}/${c.model.id}`;
      const started = Date.now();
      const out = await attempt(c, body, d.keys[c.provider.key_env] as string, f, d.quota);
      if (out.kind === "fail") {
        tried.push(`${label}: ${out.reason}`);
        if (decision.exact) break;
        continue;
      }
      const note =
        `${label}${[...decision.skipped, ...tried].length ? ` (skipped: ${[...decision.skipped, ...tried].join("; ")})` : ""}`.replace(
          /[\r\n]+/g,
          " ",
        );
      res.writeHead(out.status, {
        "content-type": out.contentType,
        "x-free-llm-proxy-route": note,
        "cache-control": "no-store",
      });
      let text = "";
      res.write(out.first);
      text += Buffer.from(out.first).toString("utf8");
      try {
        for (;;) {
          const { done, value } = await out.reader.read();
          if (done) break;
          res.write(value);
          if (text.length < 4_000_000) text += Buffer.from(value).toString("utf8");
        }
      } catch {
        // the provider dropped the stream after the first byte: nothing can be retried now
      }
      res.end();
      const t = usage.tokensFrom(text);
      const prompt = t?.prompt ?? needs(body).estTokens;
      const completion = t?.completion ?? Math.ceil(text.length / 4);
      d.quota.record(c.provider.id, c.model.id, prompt + completion);
      usage.log(
        {
          ts: Date.now(),
          provider: c.provider.id,
          model: c.model.id,
          prompt,
          completion,
          status: out.status,
          ms: Date.now() - started,
          estimated: !t,
        },
        d.stateDir,
      );
      d.onChange?.();
      return;
    }
    d.onChange?.();
    const wait = decision.waitMs === null ? 60_000 : Math.max(1000, decision.waitMs);
    const why = [...decision.skipped, ...tried];
    if (decision.candidates.length === 0 && decision.waitMs === null && !decision.skipped.length)
      return json(res, 503, {
        error: {
          code: "no_provider_keys",
          message:
            "no provider key is configured; set GROQ_API_KEY, GEMINI_API_KEY, ... (see free-llm-proxy doctor)",
        },
      });
    json(
      res,
      429,
      {
        error: {
          code: "all_providers_limited",
          message: `next free slot: ${Math.ceil(wait / 1000)}s. ${why.join("; ")}`.slice(0, 600),
        },
      },
      {
        "retry-after": String(Math.ceil(wait / 1000)),
        "x-free-llm-proxy-route": why
          .join("; ")
          .replace(/[\r\n]+/g, " ")
          .slice(0, 500),
      },
    );
  };
}

type Attempt =
  | {
      kind: "ok";
      status: number;
      contentType: string;
      first: Uint8Array;
      reader: ReadableStreamDefaultReader<Uint8Array>;
    }
  | { kind: "fail"; reason: string };

/** One provider. Falls back (returns `fail`) on any error before the first byte; once a byte exists the answer is committed. */
async function attempt(
  c: Candidate,
  body: Record<string, unknown>,
  key: string,
  f: typeof fetch,
  quota: Quota,
): Promise<Attempt> {
  const label = `${c.provider.id}/${c.model.id}`;
  let res: Response;
  try {
    res = await f(`${c.provider.base_url.replace(/\/+$/, "")}/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify({ ...body, model: c.model.id }),
    });
  } catch (error) {
    quota.cooldown(c.provider.id, null, 30_000, "unreachable");
    return { kind: "fail", reason: `unreachable (${(error as Error).message.slice(0, 60)})` };
  }
  quota.onResponse(c.provider.id, c.model.id, res.status, res.headers);
  if (res.status === 401 || res.status === 403) {
    quota.cooldown(c.provider.id, null, 600_000, "key rejected");
    return { kind: "fail", reason: `key rejected (${res.status})` };
  }
  if (!res.ok || !res.body) {
    if (res.status >= 500) quota.cooldown(c.provider.id, c.model.id, 30_000, "server error");
    await res.body?.cancel().catch(() => undefined);
    return {
      kind: "fail",
      reason:
        res.status === 429
          ? `rate limited (cooldown ${res.headers.get("retry-after") ?? "30"}s)`
          : `HTTP ${res.status}`,
    };
  }
  const reader = res.body.getReader();
  const first = await reader.read().catch(() => ({ done: true, value: undefined }));
  if (first.done || !first.value) {
    quota.cooldown(c.provider.id, c.model.id, 30_000, "empty answer");
    return { kind: "fail", reason: "empty answer" };
  }
  void label;
  return {
    kind: "ok",
    status: res.status,
    contentType: res.headers.get("content-type") ?? "application/json",
    first: first.value,
    reader,
  };
}

export function start(d: Deps, port: number): Promise<Server> {
  const server = createServer(
    (req, res) =>
      void route(d)(req, res).catch((e: Error) => json(res, 500, { error: { message: e.message } })),
  );
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve(server));
  });
}
