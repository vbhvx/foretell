/**
 * Charter (module 83): machine-checkable resolution rules and contract terms.
 *
 * A rule names a public source and a computation over that source's records that yields one
 * number, plus a comparison that turns the number into YES or NO. There is no free text in a rule:
 * given the same source payload, anyone can recompute the outcome (NFR-1).
 *
 * v1 rule family: an earthquake catalogue query ("events of magnitude >= M inside a lat/lon box
 * during a UTC window"), with two contract types:
 *   - metric "count":         how many such events were listed
 *   - metric "max_magnitude": the largest magnitude listed (0 when none)
 * Sources: "usgs.earthquakes" (the live USGS FDSN event service) and "fixture.quakes"
 * (a deterministic offline catalogue in the same GeoJSON shape, for demos and tests).
 *
 * Agora (module 43.6) adds a second rule family, the "series rule": a station time series from an
 * offline deterministic fixture ("fixture.weather", "fixture.hydro") reduced to one number. The two
 * families are told apart by `source`, so every existing quake rule and its hash stay valid.
 */
import { z } from "zod";
import { checkText } from "./guardrails.js";
import { canonicalJson, sha256 } from "./hash.js";

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;
const isoTime = z.string().regex(ISO, "UTC timestamp like 2026-12-09T00:00:00Z").refine((s) => Number.isFinite(Date.parse(s)), "invalid date");
/** Numbers with at most two decimals, so comparisons can run on exact integer hundredths. */
const hundredths = (n: number) => Math.abs(n * 100 - Math.round(n * 100)) < 1e-9;
const dec2 = z.number().finite().refine(hundredths, "at most two decimals");

export const QUAKE_SOURCES = ["usgs.earthquakes", "fixture.quakes"] as const;
export const SERIES_SOURCES = ["fixture.weather", "fixture.hydro"] as const;
export const SOURCES = [...QUAKE_SOURCES, ...SERIES_SOURCES] as const;
export type SourceId = (typeof SOURCES)[number];
export const COMPARATORS = [">=", ">", "<=", "<", "=="] as const;
export type Comparator = (typeof COMPARATORS)[number];

export const RegionSchema = z
  .object({
    minLatitude: dec2.min(-90).max(90),
    maxLatitude: dec2.min(-90).max(90),
    minLongitude: dec2.min(-180).max(180),
    maxLongitude: dec2.min(-180).max(180),
  })
  .strict()
  .refine((r) => r.minLatitude < r.maxLatitude && r.minLongitude < r.maxLongitude, "region min must be below max");

export const QuakeRuleSchema = z
  .object({
    source: z.enum(QUAKE_SOURCES),
    /** Only for fixture.quakes: which deterministic synthetic catalogue to read. */
    dataset: z.string().regex(/^[a-z0-9-]{1,32}$/).optional(),
    metric: z.enum(["count", "max_magnitude"]),
    minMagnitude: dec2.min(0).max(10),
    region: RegionSchema,
    windowStart: isoTime,
    windowEnd: isoTime,
    op: z.enum(COMPARATORS),
    threshold: dec2.min(0).max(100_000),
  })
  .strict()
  .superRefine((r, ctx) => {
    const a = Date.parse(r.windowStart);
    const b = Date.parse(r.windowEnd);
    if (!(a < b)) ctx.addIssue({ code: "custom", message: "windowStart must be before windowEnd", path: ["windowEnd"] });
    if (b - a > 31 * 86_400_000) ctx.addIssue({ code: "custom", message: "window longer than 31 days", path: ["windowEnd"] });
    if (r.metric === "count" && !Number.isInteger(r.threshold)) ctx.addIssue({ code: "custom", message: "count threshold must be an integer", path: ["threshold"] });
    if (r.source === "fixture.quakes" && !r.dataset) ctx.addIssue({ code: "custom", message: "fixture.quakes needs a dataset", path: ["dataset"] });
    if (r.source !== "fixture.quakes" && r.dataset !== undefined) ctx.addIssue({ code: "custom", message: "dataset is only for fixture.quakes", path: ["dataset"] });
  });
export type QuakeRule = z.infer<typeof QuakeRuleSchema>;

/** Series metrics and the source each one is read from. */
export const SERIES_METRICS = {
  max_temp_c: "fixture.weather",
  total_rain_mm: "fixture.weather",
  max_level_m: "fixture.hydro",
} as const;
export type SeriesMetric = keyof typeof SERIES_METRICS;

export const SeriesRuleSchema = z
  .object({
    source: z.enum(SERIES_SOURCES),
    /** The station or gauge whose deterministic series is read. */
    dataset: z.string().regex(/^[a-z0-9-]{1,32}$/),
    metric: z.enum(Object.keys(SERIES_METRICS) as [SeriesMetric, ...SeriesMetric[]]),
    windowStart: isoTime,
    windowEnd: isoTime,
    op: z.enum(COMPARATORS),
    threshold: dec2.min(-100).max(100_000),
  })
  .strict()
  .superRefine((r, ctx) => {
    const a = Date.parse(r.windowStart);
    const b = Date.parse(r.windowEnd);
    if (!(a < b)) ctx.addIssue({ code: "custom", message: "windowStart must be before windowEnd", path: ["windowEnd"] });
    if (b - a > 31 * 86_400_000) ctx.addIssue({ code: "custom", message: "window longer than 31 days", path: ["windowEnd"] });
    if (SERIES_METRICS[r.metric] !== r.source) ctx.addIssue({ code: "custom", message: `metric ${r.metric} is read from ${SERIES_METRICS[r.metric]}, not ${r.source}`, path: ["metric"] });
    if (r.metric === "max_level_m" && r.threshold < 0) ctx.addIssue({ code: "custom", message: "a river level is not negative", path: ["threshold"] });
  });
export type SeriesRule = z.infer<typeof SeriesRuleSchema>;

export const RuleSchema = z.discriminatedUnion("source", [QuakeRuleSchema, SeriesRuleSchema]);
export type Rule = QuakeRule | SeriesRule;
export const isQuakeRule = (r: Rule): r is QuakeRule => r.source === "usgs.earthquakes" || r.source === "fixture.quakes";
export const isSeriesRule = (r: Rule): r is SeriesRule => !isQuakeRule(r);

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

export const SpecSchema = z
  .object({
    question: z.string().trim().min(12).max(200),
    rule: RuleSchema,
    /** Trading stops here (ms since epoch). Must be no later than the observation window's end. */
    closeAt: z.number().int().positive(),
    /** Wait this long after the window ends before reading the source (upstream corrections). */
    finalityMs: z.number().int().min(MINUTE).max(7 * DAY),
    /** How long after a resolution anyone may dispute it. */
    disputeWindowMs: z.number().int().min(MINUTE).max(7 * DAY),
    /** If the source has not answered this long after finality, the contract is VOID. */
    resolveDeadlineMs: z.number().int().min(MINUTE).max(14 * DAY),
    /** The market maker's opening fair value, in percent. */
    initialProbability: z.number().int().min(2).max(98),
  })
  .strict();
export type ContractSpec = z.infer<typeof SpecSchema>;

export interface SpecProblem {
  path: string;
  message: string;
}

/** Full publish-time validation: schema, timing against `now`, and content guardrails. */
export function validateSpec(input: unknown, now: number): { ok: true; spec: ContractSpec } | { ok: false; problems: SpecProblem[] } {
  const parsed = SpecSchema.safeParse(input);
  if (!parsed.success) {
    return { ok: false, problems: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })) };
  }
  const spec = parsed.data;
  const problems: SpecProblem[] = [];
  const end = Date.parse(spec.rule.windowEnd);
  if (spec.closeAt <= now) problems.push({ path: "closeAt", message: "close time must be in the future" });
  if (spec.closeAt > end) problems.push({ path: "closeAt", message: "trading must close no later than the observation window ends" });
  if (!spec.question.endsWith("?")) problems.push({ path: "question", message: "a question ends with a question mark" });
  for (const h of checkText(spec.question)) {
    problems.push({ path: "question", message: `${h.kind} term not allowed in the registry: "${h.term}"` });
  }
  return problems.length ? { ok: false, problems } : { ok: true, spec };
}

/** When resolution may first be attempted: window end (or close, if later) plus finality. */
export function finalityUntil(spec: ContractSpec): number {
  return Math.max(spec.closeAt, Date.parse(spec.rule.windowEnd)) + spec.finalityMs;
}

export const ruleHash = (rule: Rule): string => sha256(canonicalJson(rule));

// --------------------------------------------------------------------------- evaluation

export interface CatalogEvent {
  id: string;
  /** null when the catalogue has no magnitude yet (never counts). */
  mag: number | null;
  timeMs: number;
  latitude: number;
  longitude: number;
}

const h = (n: number) => Math.round(n * 100);

/** The rule's number over a list of catalogue events. Pure and deterministic. */
export function evaluateRule(rule: QuakeRule, events: readonly CatalogEvent[]): number {
  const start = Date.parse(rule.windowStart);
  const end = Date.parse(rule.windowEnd);
  const r = rule.region;
  const minMag = h(rule.minMagnitude);
  const seen = new Set<string>();
  let count = 0;
  let max = 0;
  for (const e of events) {
    if (seen.has(e.id)) continue; // the same event listed twice counts once
    seen.add(e.id);
    if (e.mag === null || h(e.mag) < minMag) continue;
    if (e.timeMs < start || e.timeMs >= end) continue;
    if (e.latitude < r.minLatitude || e.latitude > r.maxLatitude) continue;
    if (e.longitude < r.minLongitude || e.longitude > r.maxLongitude) continue;
    count++;
    if (h(e.mag) > max) max = h(e.mag);
  }
  return rule.metric === "count" ? count : max / 100;
}

export function compare(value: number, op: Comparator, threshold: number): boolean {
  const a = h(value);
  const b = h(threshold);
  switch (op) {
    case ">=":
      return a >= b;
    case ">":
      return a > b;
    case "<=":
      return a <= b;
    case "<":
      return a < b;
    case "==":
      return a === b;
  }
}

export type BinaryOutcome = "YES" | "NO";
export const outcomeOf = (rule: Rule, value: number): BinaryOutcome => (compare(value, rule.op, rule.threshold) ? "YES" : "NO");

const OP_TEXT: Record<Comparator, string> = { ">=": "at least", ">": "more than", "<=": "at most", "<": "fewer than", "==": "exactly" };
const fmtUtc = (iso: string) => iso.replace("T", " ").replace(/:00Z$/, " UTC").replace(/Z$/, " UTC");
const SOURCE_TEXT: Record<SourceId, string> = {
  "usgs.earthquakes": "the USGS earthquake catalogue (earthquake.usgs.gov FDSN event service)",
  "fixture.quakes": "the offline demo catalogue (deterministic fixture, simulation only)",
  "fixture.weather": "the offline demo weather series (deterministic fixture, simulation only)",
  "fixture.hydro": "the offline demo river-gauge series (deterministic fixture, simulation only)",
};
const SERIES_TEXT: Record<SeriesMetric, (op: string, n: number) => string> = {
  max_temp_c: (op, n) => `the highest hourly temperature is ${op} ${n.toFixed(1)} degrees C`,
  total_rain_mm: (op, n) => `the total rainfall is ${op} ${n.toFixed(1)} mm`,
  max_level_m: (op, n) => `the highest river level is ${op} ${n.toFixed(2)} m`,
};

/** Plain-English rendering of a rule. It describes the computation; it does not replace it. */
export function describeRule(rule: Rule): string {
  if (isSeriesRule(rule)) {
    const when = `from ${fmtUtc(rule.windowStart)} to ${fmtUtc(rule.windowEnd)}`;
    return `Resolves YES if, in ${SOURCE_TEXT[rule.source]} [station ${rule.dataset}], ${SERIES_TEXT[rule.metric](OP_TEXT[rule.op], rule.threshold)}, ${when}. Otherwise NO.`;
  }
  const r = rule.region;
  const box = `latitude ${r.minLatitude} to ${r.maxLatitude}, longitude ${r.minLongitude} to ${r.maxLongitude}`;
  const when = `from ${fmtUtc(rule.windowStart)} to ${fmtUtc(rule.windowEnd)}`;
  const src = SOURCE_TEXT[rule.source] + (rule.dataset ? ` [dataset ${rule.dataset}]` : "");
  if (rule.metric === "count") {
    const n = rule.threshold;
    return `Resolves YES if ${src} lists ${OP_TEXT[rule.op]} ${n} earthquake${n === 1 ? "" : "s"} of magnitude ${rule.minMagnitude.toFixed(1)} or higher inside ${box}, ${when}. Otherwise NO.`;
  }
  return `Resolves YES if the largest earthquake of magnitude ${rule.minMagnitude.toFixed(1)} or higher that ${src} lists inside ${box}, ${when}, is ${OP_TEXT[rule.op]} magnitude ${rule.threshold.toFixed(1)} (0 if none). Otherwise NO.`;
}
