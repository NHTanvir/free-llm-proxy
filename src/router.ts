import type { Model, Provider } from "./catalog.ts";
import type { Config } from "./config.ts";
import type { Quota } from "./quota.ts";

export interface Need {
  tools: boolean;
  vision: boolean;
  estTokens: number;
}

export interface Candidate {
  provider: Provider;
  model: Model;
}

export interface Decision {
  candidates: Candidate[];
  skipped: string[];
  /** Milliseconds until the soonest skipped candidate frees up, or null when nothing will. */
  waitMs: number | null;
  exact: boolean;
}

export const AUTO = ["auto", "auto:tools", "auto:vision", "auto:long"];

const glob = (pattern: string, value: string): boolean =>
  new RegExp(
    `^${pattern
      .split("*")
      .map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
      .join(".*")}$`,
  ).test(value);

export function plan(
  modelName: string,
  need: Need,
  catalog: Provider[],
  keys: Record<string, string>,
  cfg: Config,
  quota: Quota,
): Decision {
  const skipped: string[] = [];
  let wait: number | null = null;
  const exact = !AUTO.includes(modelName);
  let pool: Candidate[] = [];
  if (exact) {
    const [pid, ...rest] = modelName.split("/");
    const prov = catalog.find((p) => p.id === pid);
    const model = prov?.models.find((m) => m.id === rest.join("/"));
    if (!prov || !model)
      return { candidates: [], skipped: [`unknown model ${modelName}`], waitMs: null, exact };
    pool = [{ provider: prov, model }];
  } else {
    const all = catalog.flatMap((provider) => provider.models.map((model) => ({ provider, model })));
    const seen = new Set<string>();
    for (const pat of cfg.chain)
      for (const c of all)
        if (glob(pat, `${c.provider.id}/${c.model.id}`) && !seen.has(`${c.provider.id}/${c.model.id}`)) {
          seen.add(`${c.provider.id}/${c.model.id}`);
          pool.push(c);
        }
  }
  const wantTools = need.tools || modelName === "auto:tools";
  const wantVision = need.vision || modelName === "auto:vision";
  const ok: Candidate[] = [];
  for (const c of pool) {
    const label = `${c.provider.id}/${c.model.id}`;
    if (!keys[c.provider.key_env]) {
      if (exact) skipped.push(`${label}: no key (${c.provider.key_env})`);
      continue;
    }
    if (cfg.exclude_data_use.includes(c.provider.data_use))
      skipped.push(`${c.provider.id}: data use ${c.provider.data_use} excluded`);
    else if (wantTools && !c.model.tools) skipped.push(`${label}: no tools`);
    else if (wantVision && !c.model.vision) skipped.push(`${label}: no vision`);
    else if (need.estTokens > c.model.context) skipped.push(`${label}: context ${c.model.context} too small`);
    else {
      const s = quota.check(c.provider.id, c.model.id, need.estTokens);
      if (s.ok) ok.push(c);
      else {
        skipped.push(`${label}: ${s.reason}`);
        wait = wait === null ? s.waitMs : Math.min(wait, s.waitMs);
      }
    }
  }
  if (modelName === "auto:long") ok.sort((a, b) => b.model.context - a.model.context);
  return { candidates: ok, skipped: [...new Set(skipped)], waitMs: wait, exact };
}
