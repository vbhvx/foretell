/**
 * Parser for earthquake catalogue payloads in the USGS GeoJSON "FeatureCollection" format.
 * Shared by the live USGS adapter and the offline fixture, so both go through one strict path.
 */
import { z } from "zod";
import { sha256 } from "../hash.js";
import { evaluateRule, isQuakeRule, type CatalogEvent, type QuakeRule, type Rule } from "../rules.js";
import { recomputeSeries } from "./series.js";
import { SourceError } from "./types.js";

/** USGS caps one query at 20,000 events; a full page means the answer may be truncated. */
export const CATALOG_LIMIT = 20_000;
export const MAX_PAYLOAD_BYTES = 8 * 1024 * 1024;

const FeatureSchema = z.object({
  type: z.literal("Feature"),
  id: z.string().min(1).max(64),
  properties: z.object({
    mag: z.number().finite().min(-2).max(11).nullable(),
    time: z.number().int().positive(),
  }),
  geometry: z.object({
    type: z.literal("Point"),
    coordinates: z.array(z.number().finite()).min(2).max(3),
  }),
});

const CollectionSchema = z.object({
  type: z.literal("FeatureCollection"),
  metadata: z.object({
    generated: z.number().int().positive(),
    status: z.number().int(),
    /** Present in some USGS responses; when present it must match the records sent. */
    count: z.number().int().min(0).optional(),
    limit: z.number().int().positive().optional(),
  }),
  features: z.array(FeatureSchema),
});

export interface ParsedCatalog {
  generated: number;
  events: CatalogEvent[];
}

export function parseCatalog(payload: string, url?: string): ParsedCatalog {
  let json: unknown;
  try {
    json = JSON.parse(payload);
  } catch {
    throw new SourceError("BAD_PAYLOAD", "payload is not valid JSON", url);
  }
  const r = CollectionSchema.safeParse(json);
  if (!r.success) {
    const first = r.error.issues[0];
    throw new SourceError("BAD_PAYLOAD", `payload does not match the catalogue schema at ${first?.path.join(".") || "root"}: ${first?.message}`, url);
  }
  const c = r.data;
  if (c.metadata.status !== 200) throw new SourceError("BAD_PAYLOAD", `catalogue reported status ${c.metadata.status}`, url);
  if (c.metadata.count !== undefined && c.metadata.count !== c.features.length) {
    throw new SourceError("INCOMPLETE", `catalogue says ${c.metadata.count} records but sent ${c.features.length}`, url);
  }
  if (c.features.length >= (c.metadata.limit ?? CATALOG_LIMIT)) throw new SourceError("INCOMPLETE", "catalogue page is full; the answer may be truncated", url);
  for (const f of c.features) {
    const [lon, lat] = f.geometry.coordinates as [number, number];
    if (lat < -90 || lat > 90 || lon < -180 || lon > 180) throw new SourceError("BAD_PAYLOAD", `record ${f.id} has out-of-range coordinates`, url);
  }
  return {
    generated: c.metadata.generated,
    events: c.features.map((f) => ({
      id: f.id,
      mag: f.properties.mag,
      timeMs: f.properties.time,
      longitude: f.geometry.coordinates[0]!,
      latitude: f.geometry.coordinates[1]!,
    })),
  };
}

/**
 * Audit (NFR-1): recompute the rule's number from a stored payload, and check the stored hash.
 * Used by the resolution endpoint so anyone can verify an outcome without trusting the server.
 */
export function recompute(rule: Rule, payload: string, expectedHash: string): { hashMatches: boolean; value: number | null; error: string | null } {
  const hashMatches = sha256(payload) === expectedHash;
  try {
    if (!isQuakeRule(rule)) return { hashMatches, value: recomputeSeries(rule, payload), error: null };
    return { hashMatches, value: evaluateRule(rule, parseCatalog(payload).events), error: null };
  } catch (e) {
    return { hashMatches, value: null, error: (e as Error).message };
  }
}

export function evidenceFrom(rule: QuakeRule, url: string, payload: string, retrievedAt: number) {
  if (Buffer.byteLength(payload) > MAX_PAYLOAD_BYTES) throw new SourceError("INCOMPLETE", "payload larger than the 8 MB cap", url);
  const parsed = parseCatalog(payload, url);
  return {
    source: rule.source,
    url,
    retrievedAt,
    payloadHash: sha256(payload),
    payload,
    value: evaluateRule(rule, parsed.events),
    records: parsed.events.length,
  };
}
