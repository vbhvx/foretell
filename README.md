# Foretell (86): a simulated prediction market on points

**Simulation.** Points have no cash value: they are granted on sign-up and can't be bought, sold,
withdrawn or transferred. Not a betting product.

Foretell is programme P3's lead module. It lists binary contracts whose answer comes from a named
public data source, lets people trade YES and NO shares on the P2 exchange engine, resolves each
contract automatically after close plus a finality window, keeps the evidence, runs a dispute
window, settles once, and scores forecasters with Brier scores.

| Module | What is here |
|---|---|
| 83 Charter | machine-checkable rules (`packages/core/src/rules.ts`), validation and guardrails, freeze at first trade |
| 84 Verdict | source adapters (`sources/`: live USGS, offline fixture), scheduler, evidence store, disputes |
| 85 Oddsight | probability, spread, depth, volume, history, Brier and calibration |
| 86 Foretell | the state machine on `@counterpoint/engine`: complete sets, escrow, settlement |
| 87 Contingent | positions, payoffs, mark-to-market P/L |
| 88 Spreadcraft | the two-book market-making bot |
| 89 Agora (43.6) | multi-domain market directory (earthquakes, weather, hydrology): `agora.ts`, `sources/series.ts`, `GET /v1/agora*`, `#/agora`; see `docs/AGORA.md` |

## Layout

```
packages/core   @foretell/core: deterministic domain state machine + adapters (no I/O except adapters)
apps/server     Fastify API, Postgres command log, single writer, lifecycle scheduler, seed
apps/web        Vite + React app at /app, static landing at /
fixtures        recorded USGS response used by the adapter contract test
```

Matching and the double-entry ledger are **not** reimplemented: they come from
`@counterpoint/engine` (`file:../56_Counterpoint/packages/engine`). Each contract `C<n>` becomes two
engine markets (`C<n>-YES/PTS`, `C<n>-NO/PTS`, baseScale 1, tick 1, lot 1), a per-contract escrow
`sys:esc-c<n>`, and settlement transfers. 1 point = 100 minor units, so prices are 1..99.

## Run it

Foretell builds against the engine in [counterpoint](https://github.com/vbhvx/counterpoint) through a
relative path, so clone both side by side, with counterpoint in a folder named `56_Counterpoint`:

```bash
git clone https://github.com/vbhvx/counterpoint.git 56_Counterpoint
git clone https://github.com/vbhvx/foretell.git 66_Foretell
cd 66_Foretell
```

Then:

```bash
(cd ../56_Counterpoint && npm install && npm run build:engine)
npm install
eval "$(bash scripts/pg-local.sh start)"          # throwaway Postgres 16, socket only
npm run build
DATABASE_URL=$DATABASE_URL npm run seed           # 3 days of demo history + live contracts
DATABASE_URL=$DATABASE_URL ADMIN_TOKEN=dev-admin node apps/server/dist/main.js   # http://127.0.0.1:8686
npm test                                          # needs TEST_DATABASE_URL (it is wiped)
```

## How a contract lives

`DRAFT → OPEN → CLOSED → RESOLVING → RESOLVED → SETTLED`, plus `DISPUTED` and `VOID`.
Every step is a logged command with the writer's timestamp, and every gate is checked inside the
state machine (not only by the timer): no order at or after `closeAt`, no resolution before
`finalityUntil`, evidence read after finality, settle only after the dispute window, once.

A source that is down, slow, rate-limiting, or sends malformed or truncated data records a failed
attempt and is retried; at `resolveDeadline` the contract is VOID and every share refunds 0.5 point.

## Durability

Copied from the P2 server pattern: one writer holding a Postgres advisory lock, each batch of
commands plus all projections committed in one transaction, callers answered after COMMIT, and the
in-memory state rebuilt by replaying the log if an apply or commit fails. Append-only tables are
enforced by triggers; frozen contract terms by a trigger; one resolution and one settlement per
contract by primary keys.

## Known limits

- Simulated points only; earthquake contracts (count, largest magnitude) plus Agora's weather and river-level series (max temperature, total rain, max level).
- Weather and hydrology run only on offline deterministic fixtures (synthetic, labelled as such); only earthquakes can resolve from a live feed.
- One live source (USGS FDSN event service, public domain; one request per attempt, 2 s minimum gap).
- Disputes are decided by one curator; outcomes are uphold or void (no "flip").
- Recovery replays the whole log (no snapshots yet). No WebSocket feed; pages poll.
- Demo accounts use API keys only (no email, password or OAuth).
