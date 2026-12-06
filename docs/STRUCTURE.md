# Foretell: structure record

Programme P3 (simulated prediction market). Archetype **A (end-user product) plus B (API)**, applied
per `Ideas/Docs/App_Structure_Standard.md`. Only sections marked Build or Adapt may be cited.

Guardrails that shape every row: points with no cash value, "simulation" on every screen, no
betting framing, no contentious political markets, no brand names in titles, public data used
within its terms.

| # | Section | Status | Notes or reason |
|---|---|---|---|
| 1 | Landing | Build | `apps/web/index.html` at `/`. Hero names the category, one hard fact (1,000 points, 1 point per winning share), real product UI, "Simulation" pill. Built with the design-taste-frontend kit; gate ended OPEN with 2 findings (see README). |
| 2 | Explore | Build | `/app#/` market list with status filter and search, readable without an account. |
| 2 | Pricing | N/A | Nothing is sold and points can't be bought; a pricing page would imply a purchase path that INV-8 forbids. The landing and banner say "points have no cash value". |
| 2 | About | Adapt | Landing footer and docs "Known limits": portfolio simulation, not a betting product, built on Counterpoint. No separate page. |
| 2 | Contact | Adapt | Portfolio project: the repository is the contact route. No form, so no spam surface. |
| 2 | Documentation | Build | `/app#/docs`: quick start, contracts, trading, resolution, disputes, scoring, API summary, known limits. README for developers. |
| 3 | Sign up / Log in | Adapt | Demo account = display name only; the server returns a one-time API key (`ftsim_...`, stored as SHA-256). Rate-limited per IP. No email or password because no personal data is needed for a points simulation. |
| 4 | Email verification | N/A | No email is collected. |
| 4 | OTP | N/A | No sensitive actions: there is nothing of value to protect behind a second factor. |
| 4 | OAuth | N/A | One auth approach per project; a demo key is enough and avoids linking real identities to a market product. |
| 4 | Password recovery | N/A | No passwords. A lost demo key means starting a new demo account (documented). |
| 5 | Onboarding | Adapt | The 1,000-point grant plus seeded live markets give value immediately; docs quick start is the tutorial. No profile setup. |
| 6 | Main workspace | Build | Contract page: probability chart, merged order book, trade ticket, mint/merge, forecast, resolution timeline, evidence, disputes. Loading, empty and error states on each panel. |
| 7 | Dashboard | Adapt | The market list doubles as the dashboard (status, probability, spread, volume). |
| 7 | Explore / Discover | Build | Same as 2 Explore, with filters and a no-results state. |
| 7 | Products / Services | N/A | Nothing is sold. |
| 7 | Projects / Workspace | Adapt | Contracts are the core object; curator (admin token) creates/edits/voids, users trade. |
| 7 | Analytics / Reports | Build | Oddsight: probability (hidden when thin), spread, depth, volume, price history; scoreboard with Brier scores and calibration chart plus table view; `/v1/stats` (void rate, dispute rate, adapter failures, resolution latency). |
| 7 | Notifications | N/A | No push or email channel; the event feed `GET /v1/events` serves API clients and the pages poll. |
| 7 | Messages / Inbox | N/A | Users don't communicate; disputes are the only user-to-curator channel. |
| 7 | User profile | Adapt | Portfolio page shows the display name; no avatar or visibility settings (no social features). |
| 8 | Settings | N/A | No preferences to set in v1. |
| 8 | Billing / Subscription | N/A | Points can't be bought (INV-8). Even simulated billing would be betting framing. |
| 8 | Security settings | Adapt | One key per demo account, shown once and stored hashed; sign out clears it from the device. No session list. |
| 8 | Help and support | Adapt | Docs page plus known limits. |
| 9 | Logout | Adapt | "Sign out on this device" clears the key locally (the key itself is the credential; delete revokes it server-side). |
| 9 | Deactivation | N/A | Nothing to pause; a demo account costs nothing to leave idle. |
| 9 | Deletion | Build | `DELETE /v1/me`: cancels open orders, removes display name and API key, keeps ledger entries under the pseudonymous id so market totals don't change. The name never enters the command log. Tested in `apps/server/test/api.test.ts`. |
