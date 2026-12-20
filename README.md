# free-llm-proxy: one OpenAI-compatible endpoint over the free LLM tiers you already have

```
export GROQ_API_KEY=...  GEMINI_API_KEY=...        # or ~/.config/free-llm-proxy/keys.env (chmod 600)
npx free-llm-proxy serve                            # http://127.0.0.1:8787/v1
npx free-llm-proxy explain --model auto:tools       # the routing decision, without calling anyone
npx free-llm-proxy doctor                           # test each key: status, latency, data use
npx free-llm-proxy usage                            # requests and tokens per (provider, model)
```

Point any OpenAI-compatible client at `http://127.0.0.1:8787/v1` with model `auto`, `auto:tools`, `auto:vision`, `auto:long` (largest context first) or an exact `provider/model` (no fallback).

- **Open catalog.** `catalog/providers.json` lists each free tier: base URL, models, starting limits, reset rule, capabilities, data-use note, `source`, `checked`. It ships inside the package; there is no runtime download, because the catalog decides where your keys go. If a `base_url` changes between versions you are told on the first run. Add or override providers in `~/.config/free-llm-proxy/catalog.json`.
- **Limits learned from the provider.** `retry-after` and `x-ratelimit-remaining/reset` headers and 429s set cooldowns live; catalog numbers are only starting guesses. Per-provider caps in `config.json`: `{"chain":["cerebras/*","groq/*"],"caps":{"gemini":{"rpd":200}},"exclude_data_use":["may-train"]}`.
- **Correct usage.** Counted per `(provider, model)`; the log (`usage.jsonl`) has tokens and timings only, never prompts or keys.
- **Visible routing.** Each answer carries `x-free-llm-proxy-route: groq/llama-... (skipped: gemini/... daily request cap; ...)`. A request that no provider can take gets HTTP 429 `all_providers_limited` and `retry-after` for the soonest slot.
- **Fallback only before the first byte**; streams are piped unbuffered.
- Binds `127.0.0.1` only; set `PROXY_TOKEN` to require a token. Zero dependencies. No dashboard, Docker, database, image/audio endpoints, key rotation per provider or prompt rewriting.

Exit codes: 0 ok, 1 a key failed (`doctor`), 2 usage, 3 no provider keys, 4 port in use.

## Limits

- **The bundled catalog is unverified.** Providers, model ids and limits were written from general knowledge, not checked against each provider's current terms; every entry has `checked: null`, and `catalog check` reports them. Verify a provider's page before relying on its numbers, then set `checked`.
- Not run against any real provider yet; routing, quota and streaming are covered by local fakes only.
- OpenAI-compatible providers only (no Anthropic Messages endpoint). Provider terms apply; one key per provider.

MIT licensed.
