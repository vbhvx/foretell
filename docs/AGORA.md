# Agora (module 43.6): one directory for every domain

Part of Foretell. Points only, no cash value, "simulation" on every screen. Blueprint section, written before the code.

## 1. Problem and scope
Foretell lists contracts that a public data source answers, but every contract so far is an earthquake
catalogue question. A reader cannot tell which domains exist, which data source backs a market, or find
"what closes soonest" across topics. Agora is a unified market directory over **all** domains with
filters, search, sort, source badges and a page per domain. Trading is unchanged: it uses the existing
contract page and the Counterpoint engine.

Not in scope: new trading mechanics, new settlement paths, real weather or hydrology feeds (the new
domains run on offline deterministic fixtures, labelled as such), cash value of any kind.

## 2. Domains
| Domain | Sources | Metrics | Live or offline |
|---|---|---|---|
| earthquakes | `usgs.earthquakes`, `fixture.quakes` | count of events, max magnitude | USGS live (public domain), fixture offline |
| weather | `fixture.weather` | max temperature (C), total rain (mm) | offline synthetic station series |
| hydrology | `fixture.hydro` | max river level (m) | offline synthetic gauge series |

Weather and hydrology reuse the same shape as the quake fixture: values derived from SHA-256 of
`station|hour`, so a query always returns the same observations, nothing is random, and the payload is
hashed and stored so anyone can recompute the outcome (NFR-1). Observations appear only once their
time has passed, like a live feed. The records are generated, not observed, and the UI says so.

## 3. Requirements
- FR-A1: a rule may be a quake rule (unchanged, existing contracts and hashes stay valid) or a series rule (station, metric, window, comparator, threshold).
- FR-A2: `GET /v1/agora` lists every non-draft contract with `domain`, source badge and market stats; query: `domain`, `q`, `status`, `sort` (`volume`, `closing`), `dir`.
- FR-A3: `GET /v1/agora/domains` returns per-domain counts, open counts, total volume and source badges; `GET /v1/agora/domains/:domain` is the per-domain page data.
- FR-A4: source badges name the source, say live or offline fixture, and carry the terms text.
- FR-A5: trading, minting, disputes and settlement use the existing contract endpoints for every domain.
- INV-A1: for a contract in any domain, after any trading and settlement, total paid out equals collateral locked (the existing INV-3, now tested per domain).
- INV-A2: directory filtering and sorting are pure functions of the contract list: same input, same order, ties broken by id.

## 4. Data model
No new tables. `domain` is derived from `rule.source` by one function (`domainOf`), so it can never
disagree with the rule that is frozen at first trade. `contracts.source` already stores the source id.

## 5. Interfaces
- Core (`agora.ts`): `domainOf`, `DOMAINS`, `sourceBadge`, `filterDirectory`, `domainSummaries`.
- Core (`sources/series.ts`): `FixtureSeries` adapter, `parseSeries`, `evaluateSeries`, with the same fault injection as the quake fixture.
- Server: the three `GET /v1/agora*` routes above; `fixture-fault` admin route also reaches the series adapters.
- Web: `#/agora` (directory), `#/agora/:domain` (domain page); market rows link to `#/c/:id`.

## 6. Failure and security cases
| Case | Must hold | Test |
|---|---|---|
| Unknown domain, sort or direction in a query | 400 with a reason, never a silent default | directory test |
| Series source outage, bad payload | resolver records a failed attempt, contract can go VOID, no guess | series adapter tests |
| Series rule sent to a quake source or the reverse | rejected at publish | rule tests |
| Weather or hydrology question that is contentious | same guardrails as every contract | existing guardrail path |
| Treating points as money | no cash paths added; copy repeats "points only" | review |

## 7. Increments
1. Blueprint (this file).
2. Series rules and the offline weather and hydrology adapters, with evaluation tests.
3. Domain registry and the pure directory filter and sort, with tests.
4. Per-domain conservation test through the existing engine (INV-A1).
5. Server routes, seed contracts for the new domains.
6. Web directory and domain page.
7. Docs and README.

## 8. Known limits
Two of the three domains are synthetic fixtures; only earthquakes can resolve from a live feed. The
directory reads the in-memory machine state per request, which is fine at this size and would need an
index at thousands of contracts. Volume sorting uses points traded so far, which a thin market can
inflate with a few trades (the page shows depth and spread beside it).
