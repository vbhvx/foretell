/**
 * Agora (module 43.6): one directory for every domain.
 *
 * A contract's domain is derived from the source named in its (frozen) rule, so the two can never
 * disagree. The directory itself is pure: `filterDirectory` maps (entries, query) to an ordered
 * list, with ties broken by contract id, so the same input always gives the same order (INV-A2).
 * Trading is not here: every domain trades through the existing contract endpoints and engine.
 */
import type { Contract, ContractStatus, Foretell } from "./machine.js";
import { analytics } from "./oddsight.js";
import { isQuakeRule, type SourceId } from "./rules.js";

export const DOMAIN_IDS = ["earthquakes", "weather", "hydrology"] as const;
export type DomainId = (typeof DOMAIN_IDS)[number];

export interface SourceBadge {
  source: SourceId;
  /** Short label for the badge. */
  label: string;
  /** "live" reads a real public feed; "offline" is a deterministic synthetic fixture. */
  mode: "live" | "offline";
  terms: string;
}

export interface DomainInfo {
  id: DomainId;
  label: string;
  blurb: string;
  sources: SourceId[];
}

export const SOURCE_BADGES: Record<SourceId, SourceBadge> = {
  "usgs.earthquakes": { source: "usgs.earthquakes", label: "USGS catalogue", mode: "live", terms: "USGS earthquake catalogue, public domain. Resolved from the live FDSN event service." },
  "fixture.quakes": { source: "fixture.quakes", label: "Demo catalogue", mode: "offline", terms: "Offline deterministic fixture. Records are generated, not observed." },
  "fixture.weather": { source: "fixture.weather", label: "Demo weather", mode: "offline", terms: "Offline deterministic fixture. Observations are generated, not measured." },
  "fixture.hydro": { source: "fixture.hydro", label: "Demo river gauge", mode: "offline", terms: "Offline deterministic fixture. Levels are generated, not measured." },
};

export const DOMAINS: Record<DomainId, DomainInfo> = {
  earthquakes: { id: "earthquakes", label: "Earthquakes", blurb: "Counts and largest magnitudes in an earthquake catalogue, inside a box and a time window.", sources: ["usgs.earthquakes", "fixture.quakes"] },
  weather: { id: "weather", label: "Weather", blurb: "Highest hourly temperature or total rainfall at a station over a window.", sources: ["fixture.weather"] },
  hydrology: { id: "hydrology", label: "Hydrology", blurb: "Highest river level at a gauge over a window.", sources: ["fixture.hydro"] },
};

const DOMAIN_OF: Record<SourceId, DomainId> = { "usgs.earthquakes": "earthquakes", "fixture.quakes": "earthquakes", "fixture.weather": "weather", "fixture.hydro": "hydrology" };
export const domainOf = (source: SourceId): DomainId => DOMAIN_OF[source];
export const isDomainId = (s: string): s is DomainId => (DOMAIN_IDS as readonly string[]).includes(s);

export type StatusFilter = "live" | "resolving" | "done" | "all";
export const STATUS_FILTERS: readonly StatusFilter[] = ["live", "resolving", "done", "all"];
export const SORTS = ["volume", "closing"] as const;
export type Sort = (typeof SORTS)[number];

export interface AgoraEntry {
  id: string;
  question: string;
  status: ContractStatus;
  domain: DomainId;
  source: SourceId;
  badge: SourceBadge;
  /** The station, dataset or region label the market is about, for search. */
  subject: string;
  closeAt: number;
  /** Points traded so far, minor units. */
  volumePoints: number;
  probability: number | null;
  spread: number | null;
}

export interface DirectoryQuery {
  domain?: DomainId;
  q?: string;
  status?: StatusFilter;
  sort?: Sort;
  dir?: "asc" | "desc";
}

const STATUS_GROUP: Record<StatusFilter, readonly ContractStatus[] | null> = {
  live: ["OPEN"],
  resolving: ["CLOSED", "RESOLVING", "RESOLVED", "DISPUTED"],
  done: ["SETTLED", "VOID"],
  all: null,
};

/** One directory row for a published contract. Drafts are not listed. */
export function agoraEntry(f: Foretell, c: Contract, now: number): AgoraEntry | null {
  if (c.status === "DRAFT") return null;
  const rule = c.spec.rule;
  const a = c.publishedAt !== null ? analytics(f, c.id, now, 0) : null;
  return {
    id: c.id,
    question: c.spec.question,
    status: c.status,
    domain: domainOf(rule.source),
    source: rule.source,
    badge: SOURCE_BADGES[rule.source],
    subject: isQuakeRule(rule) ? (rule.dataset ?? "") : rule.dataset,
    closeAt: c.spec.closeAt,
    volumePoints: a?.volume.points ?? 0,
    probability: a?.probability ?? null,
    spread: a?.spread ?? null,
  };
}

export function agoraEntries(f: Foretell, now: number): AgoraEntry[] {
  return f.contracts().flatMap((c) => agoraEntry(f, c, now) ?? []);
}

/**
 * Filter then sort. Default sort is soonest closing first; volume defaults to largest first.
 * Search needs every word to appear in the question, id, subject, domain or source label.
 */
export function filterDirectory(entries: readonly AgoraEntry[], query: DirectoryQuery = {}): AgoraEntry[] {
  const group = STATUS_GROUP[query.status ?? "all"];
  const words = (query.q ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  const sort = query.sort ?? "closing";
  const dir = query.dir ?? (sort === "volume" ? "desc" : "asc");
  const sign = dir === "asc" ? 1 : -1;
  return entries
    .filter((e) => (!query.domain || e.domain === query.domain) && (!group || group.includes(e.status)))
    .filter((e) => {
      if (!words.length) return true;
      const hay = `${e.question} ${e.id} ${e.subject} ${DOMAINS[e.domain].label} ${e.badge.label}`.toLowerCase();
      return words.every((w) => hay.includes(w));
    })
    .sort((a, b) => {
      const d = sort === "volume" ? a.volumePoints - b.volumePoints : a.closeAt - b.closeAt;
      return sign * d || a.id.localeCompare(b.id);
    });
}

/** Strict parse of raw query-string values: unknown values are an error, never a silent default. */
export function parseDirectoryQuery(raw: Record<string, unknown>): { ok: true; query: DirectoryQuery } | { ok: false; error: string } {
  const one = (k: string): string | undefined => (typeof raw[k] === "string" && raw[k] !== "" ? (raw[k] as string) : undefined);
  const query: DirectoryQuery = {};
  const domain = one("domain");
  if (domain !== undefined) {
    if (!isDomainId(domain)) return { ok: false, error: `unknown domain "${domain}" (one of ${DOMAIN_IDS.join(", ")})` };
    query.domain = domain;
  }
  const status = one("status");
  if (status !== undefined) {
    if (!(STATUS_FILTERS as readonly string[]).includes(status)) return { ok: false, error: `unknown status "${status}" (one of ${STATUS_FILTERS.join(", ")})` };
    query.status = status as StatusFilter;
  }
  const sort = one("sort");
  if (sort !== undefined) {
    if (!(SORTS as readonly string[]).includes(sort)) return { ok: false, error: `unknown sort "${sort}" (one of ${SORTS.join(", ")})` };
    query.sort = sort as Sort;
  }
  const dir = one("dir");
  if (dir !== undefined) {
    if (dir !== "asc" && dir !== "desc") return { ok: false, error: `unknown dir "${dir}" (asc or desc)` };
    query.dir = dir;
  }
  const q = one("q");
  if (q !== undefined) {
    if (q.length > 100) return { ok: false, error: "q is longer than 100 characters" };
    query.q = q;
  }
  return { ok: true, query };
}

export interface DomainSummary extends DomainInfo {
  badges: SourceBadge[];
  contracts: number;
  open: number;
  /** Points traded so far across the domain, minor units. */
  volumePoints: number;
}

export function domainSummaries(entries: readonly AgoraEntry[]): DomainSummary[] {
  return DOMAIN_IDS.map((id) => {
    const mine = entries.filter((e) => e.domain === id);
    return {
      ...DOMAINS[id],
      badges: DOMAINS[id].sources.map((s) => SOURCE_BADGES[s]),
      contracts: mine.length,
      open: mine.filter((e) => e.status === "OPEN").length,
      volumePoints: mine.reduce((n, e) => n + e.volumePoints, 0),
    };
  });
}
