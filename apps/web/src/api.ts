/** Thin client for the Foretell v1 API. A demo key lives in localStorage on this device only; email accounts use an HttpOnly session cookie. */
const KEY = "foretell.demoKey";
const NAME = "foretell.demoName";

let accountActive = false;

export const session = {
  /** True when an email-account session is active (cookie held by the browser; the page cannot read it). */
  setAccount(v: boolean) {
    accountActive = v;
  },
  /** Signed in either way: demo key on this device, or an email account session. */
  active(): boolean {
    return accountActive || session.key() !== null;
  },
  key(): string | null {
    try {
      return localStorage.getItem(KEY);
    } catch {
      return null;
    }
  },
  name(): string | null {
    try {
      return localStorage.getItem(NAME);
    } catch {
      return null;
    }
  },
  set(key: string, name: string) {
    try {
      localStorage.setItem(KEY, key);
      localStorage.setItem(NAME, name);
    } catch {
      /* storage blocked: the key lives for this page only */
    }
  },
  clear() {
    try {
      localStorage.removeItem(KEY);
      localStorage.removeItem(NAME);
    } catch {
      /* ignore */
    }
  },
};

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly detail: string | null,
  ) {
    super(detail ? `${code}: ${detail}` : code);
  }
}

export async function api<T = any>(path: string, init: { method?: string; body?: unknown; auth?: boolean } = {}): Promise<T> {
  const headers: Record<string, string> = {};
  if (init.body !== undefined) headers["content-type"] = "application/json";
  const k = session.key();
  if (k) headers.authorization = `Bearer ${k}`;
  const r = await fetch(path, { method: init.method ?? "GET", headers, body: init.body === undefined ? undefined : JSON.stringify(init.body) });
  const text = await r.text();
  const data = text ? JSON.parse(text) : null;
  if (!r.ok) throw new ApiError(r.status, data?.error ?? `HTTP_${r.status}`, data?.detail ?? null);
  return data as T;
}

export interface QuakeRule {
  source: "usgs.earthquakes" | "fixture.quakes";
  dataset?: string;
  metric: "count" | "max_magnitude";
  minMagnitude: number;
  region: { minLatitude: number; maxLatitude: number; minLongitude: number; maxLongitude: number };
  windowStart: string;
  windowEnd: string;
  op: string;
  threshold: number;
}

/** Agora: a station time series from an offline fixture (weather, hydrology). */
export interface SeriesRule {
  source: "fixture.weather" | "fixture.hydro";
  dataset: string;
  metric: "max_temp_c" | "total_rain_mm" | "max_level_m";
  windowStart: string;
  windowEnd: string;
  op: string;
  threshold: number;
}

export type Rule = QuakeRule | SeriesRule;

export type DomainId = "earthquakes" | "weather" | "hydrology";

export interface SourceBadge {
  source: string;
  label: string;
  mode: "live" | "offline";
  terms: string;
}

export interface AgoraEntry {
  id: string;
  question: string;
  status: string;
  domain: DomainId;
  source: string;
  badge: SourceBadge;
  subject: string;
  closeAt: number;
  volumePoints: number;
  probability: number | null;
  spread: number | null;
}

export interface DomainSummary {
  id: DomainId;
  label: string;
  blurb: string;
  badges: SourceBadge[];
  contracts: number;
  open: number;
  volumePoints: number;
}

export interface MarketSummary {
  probability: number | null;
  thin: boolean;
  bestBid: number | null;
  bestAsk: number | null;
  spread: number | null;
  mid: number | null;
  lastYesPrice: number | null;
  volume: { trades: number; shares: number; points: number; last24hShares: number };
  depth: { bidShares: number; askShares: number };
  collateral: number;
  pairs: number;
}

export interface Contract {
  id: string;
  question: string;
  status: string;
  rule: Rule;
  ruleText: string;
  ruleHash: string;
  source: string;
  sourceTerms: string;
  sourceUrl: string;
  initialProbability: number;
  publishedAt: number | null;
  closeAt: number;
  finalityUntil: number;
  resolveDeadline: number;
  disputeUntil: number | null;
  frozenAt: number | null;
  frozenRuleHash: string | null;
  attempts: number;
  lastAttemptError: string | null;
  resolution: null | { outcome: "YES" | "NO"; value: number; source: string; url: string; payloadHash: string; retrievedAt: number; resolvedAt: number; records: number };
  settlement: null | { kind: "settle" | "void"; outcome: string | null; collateralLocked: number; paidOut: number; holders: number; at: number; reason: string | null };
  market: MarketSummary | null;
  books?: { yes: Book; no: Book; combined: Book };
  history?: Array<{ ts: number; yes: number; qty: number }>;
  disputes?: Array<{ id: number; openedByName: string; reason: string; status: string; openedAt: number; decidedAt: number | null; note: string | null }>;
}

export interface Book {
  bids: Array<[number, number]>;
  asks: Array<[number, number]>;
}

export const pts = (minor: number) => `${(minor / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
export const cents = (p: number) => `${(p / 100).toFixed(2)}`;
export const pct = (p: number | null) => (p === null ? "n/a" : `${Math.round(p * 100)}%`);
export const when = (ms: number | null) =>
  ms === null ? "n/a" : new Date(ms).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "UTC" }) + " UTC";
export function until(ms: number, now = Date.now()): string {
  const d = ms - now;
  const a = Math.abs(d);
  const s = a < 3_600_000 ? `${Math.max(1, Math.round(a / 60_000))} min` : a < 172_800_000 ? `${Math.round(a / 3_600_000)} h` : `${Math.round(a / 86_400_000)} d`;
  return d >= 0 ? `in ${s}` : `${s} ago`;
}
