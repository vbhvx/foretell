# Foretell user flow

Foretell is a **simulation**. Points have no cash value and cannot be bought, sold, withdrawn or transferred.
Plans, cards and invoices are simulated too: no money moves, and billing never touches points, orders or settlement.

This document describes the account flow added on top of the market (the "Rivet" flow, adapted to a prediction market).

## Design decisions

- **Demo key accounts stay.** `POST /v1/accounts` and `ftsim_` keys work exactly as before. Email accounts are added beside them.
- **Identity lives outside the event log.** Email, password hash, sessions, tokens, 2FA, plans, cards, invoices, notifications and
  support threads are plain tables (schema version 2, additive). Nothing in them is written to `commands`. The only thing an email
  account adds to the log is the same `RegisterUser` (and, on deletion, `DeleteUser`) command a demo account already used, so
  replay and recovery are unchanged. `accounts.user_id` points at the trading user by reference.
- **Billing is simulated.** Plan changes never submit a command to the market. A test checks that points and the ledger invariants
  are identical before and after an upgrade.
- **Plan limits are usage limits only** (orders, forecasts, API requests per month; API keys held). Every plan has every feature.
  Limits apply to email accounts; demo-key callers are unlimited, as before.
- **Hash routes.** The app stays a hash-routed SPA at `/app`, so existing links such as `/app#/c/C1` keep working. The static landing
  page stays at `/`.

## Pages (`/app#/...`)

| Area | Routes |
|---|---|
| Public | `explore`, `pricing` (Free, Analyst, Desk), `about`, `contact` (mailto, not saved), `docs`, `help`, plus the existing `markets`, `agora`, `c/<id>`, `scoreboard` |
| Auth | `signup` (plan banner from `?plan=`), `login` (reactivate button, demo start, OAuth buttons if configured), `2fa`, `forgot`, `reset?token=`, `verify?token=` |
| Onboarding | `onboarding`: 1 profile (name, organization, role), 2 preferences (domains, theme, email choices), 3 portfolio (name, time zone, focus), 4 launch checklist |
| App | `dashboard`, `portfolio` (positions and open orders), `forecasts`, `disputes`, `notifications`, `messages`, `profile`, `settings`, `billing`, `security` |

Adaptations: Workspace is Portfolio; Projects are Forecasts and contracts; Products are the Agora domains; Analytics is the
Scoreboard (calibration); Files was dropped (nothing to store); Messages is support threads. The launch checklist is: verify
email, starting points ready, first trade, first forecast, create an API key.

## API added (all under `/v1`)

- Auth: `auth/signup`, `auth/login`, `auth/2fa/email`, `auth/2fa/verify`, `auth/logout`, `auth/session`, `auth/verify-email`,
  `auth/resend-verification`, `auth/forgot`, `auth/reset`, `auth/oauth/:provider/start|callback` (404 unless configured).
- Account: `account` (GET, PATCH), `account/onboarding/:step`, `account/onboarding`, `dashboard`, `me/forecasts`, `notifications*`,
  `account/activity`, `account/password`, `account/sessions`, `account/2fa*`, `account/api-keys`, `account/deactivate`, `account/delete`.
- Billing (simulated): `plans`, `billing`, `billing/plan`, `billing/cancel`, `billing/resume`, `billing/cards`.
- Support: `help`, `threads*`, `admin/threads/:id/reply` (curator token). Development only: `dev/outbox`.

## Rules (each has a test)

- Logged-out user opening a protected page is sent to login and returned there (`next`, same-app paths only).
- Unfinished onboarding redirects every page to onboarding (except the emailed verify link).
- Logged-in user opening login or signup is sent to the dashboard (or onboarding).
- Unknown addresses go to the dashboard (logged in) or login (logged out).
- API keys and emailed 2FA codes need a verified email.
- Deactivate, delete, turning off 2FA, new recovery codes and password change need the current password. `DELETE /v1/me` is refused
  for email accounts so it cannot bypass this.
- Password reset signs out everywhere. Changing the password signs out other sessions.

## Security

- Passwords: scrypt with a per-password salt. Session tokens, email/reset tokens, emailed codes and recovery codes are stored as SHA-256
  hashes. Reset and verify links work once and expire (1 h / 24 h). Own RFC 6238 TOTP with replay protection.
- Session cookie `ft_session`: HttpOnly, SameSite=Lax, Secure over https or `COOKIE_SECURE=1`. State-changing requests that use ambient
  cookies are refused when the `Origin` is not the app's own (also covers login CSRF). Bearer-key and curator-token calls are exempt.
- Login and reset answer the same for unknown and known emails, and unknown accounts still spend a password hash. Signup does say when
  an email is already registered (409); that is a deliberate usability trade-off.
- Rate limits are **in process memory** (`@fastify/rate-limit` per IP, plus per-email lockout and per-account limits). They protect
  one instance; a multi-instance deployment needs a shared store.
- No real card is taken: only the documented test card numbers are accepted, and only brand and last four digits are stored.

## Deviations and things not done

- No file section (nothing to store). No separate Products page (Agora domains cover it).
- Email is never sent. With no provider configured, mail is logged and, in `NODE_ENV=development|test` (or `MAIL_DEV_OUTBOX=1`),
  kept in `dev_emails` and readable at `GET /v1/dev/outbox?to=`. A real provider is not wired.
- OAuth (Google, GitHub) is implemented but only appears when `GOOGLE_CLIENT_ID/SECRET` or `GITHUB_CLIENT_ID/SECRET` are set. The
  callback is tested with a faked provider; it has not been run against the real providers.
- Notifications about contracts are computed when you open the dashboard or notifications page, not pushed. Email preferences are stored
  but nothing is emailed.
- Support replies come from the curator route; there is no staff console.
- Plan renewal and cancellation are applied lazily the next time the account is read; there is no billing scheduler.
- The web app has no browser end-to-end tests (the repo has none); the route rules are covered by a pure function test.

## Configuration

`DATABASE_URL`, `ADMIN_TOKEN`, `APP_URL` (emailed links, OAuth redirect), `AUTH_PER_MIN` (default 30), `COOKIE_SECURE`,
`MAIL_DEV_OUTBOX`, and optional OAuth variables above.

## Running the tests locally

The tests wipe the database they are pointed at, so use a throwaway one:

```bash
createdb foretell_flow_scratch                      # or: eval "$(bash scripts/pg-local.sh start)"
export TEST_DATABASE_URL=postgres://localhost/foretell_flow_scratch
npm run typecheck && npm test && npm run build
dropdb foretell_flow_scratch
```

Files: `apps/server/test/account.test.ts` (signup, verification, login, recovery, 2FA, sessions, API keys, onboarding, billing and
limits, deactivation, deletion, OAuth, same-origin, replay with accounts present), `apps/server/test/guard.test.ts` (route rules).
`@counterpoint/engine` must resolve to a built Counterpoint engine (see the README); the dependency path in `package.json` points at
`../56_Counterpoint/packages/engine`, which only exists in the sibling-clone layout.
