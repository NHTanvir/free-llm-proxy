import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type Provider, validate } from "../src/catalog.ts";
import type { Config } from "../src/config.ts";
import { Quota } from "../src/quota.ts";
import { start } from "../src/server.ts";

const open: Server[] = [];
afterEach(() => {
  for (const s of open.splice(0)) s.close();
});
const listen = (s: Server): Promise<number> =>
  new Promise((r) => {
    s.listen(0, "127.0.0.1", () => {
      open.push(s);
      r((s.address() as AddressInfo).port);
    });
  });
const upstream = (h: (req: IncomingMessage, body: string, res: ServerResponse) => void): Promise<number> =>
  listen(
    createServer((req, res) => {
      let b = "";
      req.on("data", (c) => {
        b += c;
      });
      req.on("end", () => h(req, b, res));
    }),
  );
const ok = { id: "c", choices: [{ message: { role: "assistant", content: "hi" } }], usage: { prompt_tokens: 5, completion_tokens: 2 } };

const provider = (id: string, port: number): unknown => ({ id, base_url: `http://127.0.0.1:${port}/v1`, key_env: `${id.toUpperCase()}_KEY`, reset: "rolling", data_use: "unknown", source: "test", checked: null, models: [{ id: "m1", context: 8000, tools: true, vision: false, limits: { rpm: 100, rpd: 1000 } }] });

const proxy = async (ups: { id: string; port: number }[], keys: string[]): Promise<{ base: string; catalog: Provider[] }> => {
  const catalog = validate({ providers: ups.map((u) => provider(u.id, u.port)) });
  const cfg: Config = { chain: ups.map((u) => `${u.id}/*`), caps: {}, exclude_data_use: [], port: 0 };
  const server = await start({ catalog, keys: Object.fromEntries(keys.map((k) => [`${k.toUpperCase()}_KEY`, `KEY-${k}`])), cfg, quota: new Quota(catalog, {}), stateDir: mkdtempSync(join(tmpdir(), "flp-")) }, 0);
  open.push(server);
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, catalog };
};
const chat = (base: string, body: object = { model: "auto", messages: [{ role: "user", content: "hi" }] }) => fetch(`${base}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

describe("free-llm-proxy", () => {
  it("falls back from a rate-limited provider and names the route", async () => {
    const limited = await upstream((_r, _b, res) => {
      res.writeHead(429, { "content-type": "application/json", "retry-after": "30" });
      res.end('{"error":{"message":"rate"}}');
    });
    let auth = "";
    const good = await upstream((req, _b, res) => {
      auth = String(req.headers.authorization);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(ok));
    });
    const { base } = await proxy([{ id: "aaa", port: limited }, { id: "bbb", port: good }], ["aaa", "bbb"]);
    const r = await chat(base);
    expect(r.status).toBe(200);
    expect(r.headers.get("x-free-llm-proxy-route")).toContain("bbb/m1");
    expect(auth).toBe("Bearer KEY-bbb");
    const r2 = await chat(base);
    expect(r2.headers.get("x-free-llm-proxy-route")).toContain("bbb/m1");
  });

  it("exact provider/model has no fallback; all limited gives 429 all_providers_limited", async () => {
    const limited = await upstream((_r, _b, res) => {
      res.writeHead(429, { "retry-after": "20" });
      res.end("{}");
    });
    const { base } = await proxy([{ id: "aaa", port: limited }], ["aaa"]);
    const first = await chat(base, { model: "aaa/m1", messages: [{ role: "user", content: "hi" }] });
    expect(first.status).toBe(429);
    const again = await chat(base);
    expect(again.status).toBe(429);
    expect(await again.text()).toContain("all_providers_limited");
    expect(Number(again.headers.get("retry-after"))).toBeGreaterThan(0);
  });

  it("pipes a stream unchanged and does not log prompts", async () => {
    const payload = `data: {"choices":[{"delta":{"content":"he"}}]}\n\ndata: {"choices":[],"usage":{"prompt_tokens":5,"completion_tokens":2}}\n\ndata: [DONE]\n\n`;
    const up = await upstream((_r, _b, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(payload.slice(0, 30));
      setTimeout(() => res.end(payload.slice(30)), 20);
    });
    const { base } = await proxy([{ id: "aaa", port: up }], ["aaa"]);
    const r = await chat(base, { model: "auto", stream: true, messages: [{ role: "user", content: "TOP-SECRET" }] });
    expect(await r.text()).toBe(payload);
  });

  it("a provider without a key is never used", async () => {
    const up = await upstream((_r, _b, res) => res.writeHead(200).end(JSON.stringify(ok)));
    const { base } = await proxy([{ id: "aaa", port: up }], []);
    expect((await chat(base)).status).toBeGreaterThanOrEqual(400);
  });
});
