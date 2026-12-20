import type { Limits, Provider } from "./catalog.ts";

export interface Slot {
  ok: boolean;
  reason?: string;
  waitMs: number;
}

const HOUR = 3_600_000;
const free = (): Slot => ({ ok: true, waitMs: 0 });

/** Seconds from "2m59.56s", "45s", "250ms", "1h2m" or a plain number of seconds. */
export function parseDuration(v: string | null | undefined): number | null {
  if (!v) return null;
  if (/^\d+(\.\d+)?$/.test(v.trim())) return Number(v) * 1000;
  let ms = 0;
  let any = false;
  for (const m of v.matchAll(/(\d+(?:\.\d+)?)(ms|h|m|s)/g)) {
    any = true;
    ms +=
      Number(m[1]) *
      (({ ms: 1, s: 1000, m: 60_000, h: HOUR } as Record<string, number>)[m[2] as string] ?? 0);
  }
  return any ? Math.round(ms) : null;
}

export function retryAfterMs(v: string | null | undefined, now: number): number | null {
  if (!v) return null;
  if (/^\d+(\.\d+)?$/.test(v.trim())) return Number(v) * 1000;
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : Math.max(0, t - now);
}

/** The local-calendar day start in a time zone, as ms since the start of the current day there. */
function sinceMidnight(now: number, tz: string): number {
  const p = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
    hourCycle: "h23",
  }).formatToParts(new Date(now));
  const g = (t: string): number => Number(p.find((x) => x.type === t)?.value ?? 0);
  return ((g("hour") * 60 + g("minute")) * 60 + g("second")) * 1000 + (now % 1000);
}

export function dayKey(reset: Provider["reset"], now: number): string {
  if (reset === "rolling") return "rolling";
  const tz = reset === "utc" ? "UTC" : "America/Los_Angeles";
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(new Date(now));
}

export function msToReset(reset: Provider["reset"], now: number): number {
  if (reset === "rolling") return HOUR;
  return 86_400_000 - sinceMidnight(now, reset === "utc" ? "UTC" : "America/Los_Angeles");
}

export interface CounterState {
  stamps: number[];
  tokenStamps: [number, number][];
  dayKey: string;
  buckets: Record<string, [number, number]>;
  cooldownUntil: number;
  cooldownReason: string;
  hdrUntil: number;
}

/** Requests and tokens in a rolling minute and in a day (rolling in hourly buckets, or reset at UTC or Pacific midnight). */
export class Counter {
  s: CounterState = {
    stamps: [],
    tokenStamps: [],
    dayKey: "",
    buckets: {},
    cooldownUntil: 0,
    cooldownReason: "",
    hdrUntil: 0,
  };

  constructor(
    public limits: Limits,
    public reset: Provider["reset"],
  ) {}

  private roll(now: number): void {
    this.s.stamps = this.s.stamps.filter((t) => now - t < 60_000);
    this.s.tokenStamps = this.s.tokenStamps.filter(([t]) => now - t < 60_000);
    if (this.reset === "rolling") {
      const cut = Math.floor(now / HOUR) - 24;
      for (const k of Object.keys(this.s.buckets)) if (Number(k) <= cut) delete this.s.buckets[k];
    } else {
      const k = dayKey(this.reset, now);
      if (this.s.dayKey !== k) {
        this.s.dayKey = k;
        this.s.buckets = {};
      }
    }
  }

  private day(now: number): [number, number] {
    this.roll(now);
    let r = 0;
    let t = 0;
    for (const [a, b] of Object.values(this.s.buckets)) {
      r += a;
      t += b;
    }
    return [r, t];
  }

  check(now: number, estTokens: number): Slot {
    this.roll(now);
    if (this.s.cooldownUntil > now)
      return {
        ok: false,
        reason: `${this.s.cooldownReason || "cooldown"} ${Math.ceil((this.s.cooldownUntil - now) / 1000)}s`,
        waitMs: this.s.cooldownUntil - now,
      };
    if (this.s.hdrUntil > now)
      return {
        ok: false,
        reason: `provider says no requests left for ${Math.ceil((this.s.hdrUntil - now) / 1000)}s`,
        waitMs: this.s.hdrUntil - now,
      };
    const l = this.limits;
    if (l.rpm !== undefined && this.s.stamps.length >= l.rpm)
      return {
        ok: false,
        reason: "per-minute request limit",
        waitMs: 60_000 - (now - (this.s.stamps[0] as number)),
      };
    const tm = this.s.tokenStamps.reduce((n, [, k]) => n + k, 0);
    if (l.tpm !== undefined && tm + estTokens > l.tpm)
      return {
        ok: false,
        reason: "per-minute token limit",
        waitMs: 60_000 - (now - ((this.s.tokenStamps[0]?.[0] as number | undefined) ?? now)),
      };
    const [dr, dt] = this.day(now);
    if (l.rpd !== undefined && dr >= l.rpd)
      return { ok: false, reason: "daily request cap", waitMs: msToReset(this.reset, now) };
    if (l.tpd !== undefined && dt + estTokens > l.tpd)
      return { ok: false, reason: "daily token cap", waitMs: msToReset(this.reset, now) };
    return free();
  }

  record(now: number, tokens: number): void {
    this.roll(now);
    this.s.stamps.push(now);
    if (tokens) this.s.tokenStamps.push([now, tokens]);
    const k = this.reset === "rolling" ? String(Math.floor(now / HOUR)) : "d";
    const b = this.s.buckets[k] ?? [0, 0];
    this.s.buckets[k] = [b[0] + 1, b[1] + tokens];
  }

  cooldown(now: number, ms: number, reason: string): void {
    this.s.cooldownUntil = Math.max(this.s.cooldownUntil, now + ms);
    this.s.cooldownReason = reason;
  }
}

export class Quota {
  private models = new Map<string, Counter>();
  private providers = new Map<string, Counter>();

  constructor(
    private catalog: Provider[],
    private caps: Record<string, Limits>,
    public now: () => number = Date.now,
  ) {}

  private model(p: string, m: string): Counter {
    const k = `${p}/${m}`;
    let c = this.models.get(k);
    if (!c) {
      const prov = this.catalog.find((x) => x.id === p);
      c = new Counter(prov?.models.find((x) => x.id === m)?.limits ?? {}, prov?.reset ?? "rolling");
      this.models.set(k, c);
    }
    return c;
  }

  private provider(p: string): Counter {
    let c = this.providers.get(p);
    if (!c) {
      c = new Counter(this.caps[p] ?? {}, this.catalog.find((x) => x.id === p)?.reset ?? "rolling");
      this.providers.set(p, c);
    }
    return c;
  }

  check(p: string, m: string, estTokens: number): Slot {
    const now = this.now();
    const a = this.provider(p).check(now, estTokens);
    if (!a.ok) return { ...a, reason: `${p} ${a.reason}` };
    const b = this.model(p, m).check(now, estTokens);
    return b.ok ? b : { ...b, reason: `${m} ${b.reason}` };
  }

  record(p: string, m: string, tokens: number): void {
    this.provider(p).record(this.now(), tokens);
    this.model(p, m).record(this.now(), tokens);
  }

  cooldown(p: string, m: string | null, ms: number, reason: string): void {
    (m ? this.model(p, m) : this.provider(p)).cooldown(this.now(), ms, reason);
  }

  /** Learn from the provider's own numbers: retry-after, and x-ratelimit-remaining/reset headers. */
  onResponse(p: string, m: string, status: number, h: Headers): void {
    const now = this.now();
    const retry = retryAfterMs(h.get("retry-after"), now);
    if (status === 429 || status === 503)
      this.cooldown(
        p,
        m,
        Math.max(retry ?? 0, 1000) || 30_000,
        `${status === 429 ? "rate limited" : "unavailable"}`,
      );
    const rem = h.get("x-ratelimit-remaining-requests");
    const reset = parseDuration(h.get("x-ratelimit-reset-requests"));
    if (rem !== null && Number(rem) <= 0 && reset) this.model(p, m).s.hdrUntil = now + reset;
  }

  snapshot(): { models: Record<string, CounterState>; providers: Record<string, CounterState> } {
    return {
      models: Object.fromEntries([...this.models].map(([k, c]) => [k, c.s])),
      providers: Object.fromEntries([...this.providers].map(([k, c]) => [k, c.s])),
    };
  }

  restore(snap: { models?: Record<string, CounterState>; providers?: Record<string, CounterState> }): void {
    for (const [k, s] of Object.entries(snap.models ?? {})) {
      const [p, ...m] = k.split("/");
      this.model(p as string, m.join("/")).s = s;
    }
    for (const [k, s] of Object.entries(snap.providers ?? {})) this.provider(k).s = s;
  }
}
