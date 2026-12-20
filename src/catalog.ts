import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import bundled from "../catalog/providers.json" with { type: "json" };
import { configDir } from "./config.ts";

export interface Limits {
  rpm?: number;
  rpd?: number;
  tpm?: number;
  tpd?: number;
}

export interface Model {
  id: string;
  context: number;
  tools: boolean;
  vision: boolean;
  limits: Limits;
}

export interface Provider {
  id: string;
  base_url: string;
  key_env: string;
  models: Model[];
  reset: "rolling" | "utc" | "pacific";
  data_use: "may-train" | "no-train" | "unknown";
  source: string;
  checked: string | null;
}

export class CatalogError extends Error {}

export function validate(raw: unknown, where = "catalog"): Provider[] {
  const list = (raw as { providers?: unknown }).providers;
  if (!Array.isArray(list)) throw new CatalogError(`${where}: "providers" must be a list`);
  return list.map((p: Record<string, unknown>) => {
    const id = String(p.id ?? "");
    if (!/^[a-z0-9-]+$/.test(id))
      throw new CatalogError(`${where}: provider id "${id}" must be lowercase letters, digits or -`);
    if (typeof p.base_url !== "string" || !/^https?:\/\//.test(p.base_url))
      throw new CatalogError(`${where}: ${id}.base_url must be an http(s) URL`);
    if (typeof p.key_env !== "string" || !p.key_env)
      throw new CatalogError(`${where}: ${id}.key_env is required`);
    if (typeof p.source !== "string" || !p.source)
      throw new CatalogError(`${where}: ${id}.source is required (where the limits come from)`);
    if (p.checked !== null && !/^\d{4}-\d{2}-\d{2}$/.test(String(p.checked)))
      throw new CatalogError(`${where}: ${id}.checked must be YYYY-MM-DD, or null while unverified`);
    if (!["rolling", "utc", "pacific"].includes(String(p.reset)))
      throw new CatalogError(`${where}: ${id}.reset must be rolling, utc or pacific`);
    if (!Array.isArray(p.models) || p.models.length === 0)
      throw new CatalogError(`${where}: ${id} needs models`);
    for (const m of p.models as Record<string, unknown>[])
      if (typeof m.id !== "string" || typeof m.context !== "number")
        throw new CatalogError(`${where}: ${id} has a model without id or context`);
    return p as unknown as Provider;
  });
}

export function loadCatalog(dir = configDir()): Provider[] {
  const base = validate(bundled, "bundled catalog");
  const f = join(dir, "catalog.json");
  if (!existsSync(f)) return base;
  const extra = validate(JSON.parse(readFileSync(f, "utf8")), f);
  const ids = new Set(extra.map((p) => p.id));
  return [...base.filter((p) => !ids.has(p.id)), ...extra];
}

/** Providers whose check date is missing or older than `days`. */
export function stale(catalog: Provider[], now = new Date(), days = 90): { id: string; why: string }[] {
  return catalog.flatMap((p) => {
    if (!p.checked) return [{ id: p.id, why: "never verified (checked is null)" }];
    const age = (now.getTime() - Date.parse(p.checked)) / 86_400_000;
    return age > days ? [{ id: p.id, why: `checked ${Math.floor(age)} days ago` }] : [];
  });
}
