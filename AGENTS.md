<!-- senior-loop -->
# Foretell
A simulated prediction market. Points have no cash value.

## Stack
React, Vite, Fastify, PostgreSQL (`pg`), TypeScript, Zod, Vitest

## Run locally
```bash
npm install
eval "$(bash scripts/pg-local.sh start)"
npm run seed
npm run dev
```

## Check your work
```bash
npm test
npm run typecheck
# focused: test:core, test:server
```
Tests WIPE `TEST_DATABASE_URL`. `eval "$(bash scripts/pg-local.sh start)"` gives a throwaway one.

## Layout
- `apps/`: server, web
- `fixtures/`
- `packages/`: core
- `scripts/`

## Rules
- Before writing code, explain your plan in plain English and wait for my OK.
- Make small changes: one slice a user can do end to end, readable in about two minutes.
- Never delete or rewrite files I did not mention.
- No new libraries, and no changes to stored data shapes, without asking.
- If the same bug survives two fixes, stop and tell me what you learned so I can restart clean.
- Money and quantities are stored as integer minor units (`amount_cents`) and exact decimals (`amount`). Keep each column's type and never do this math in floating point.
- In your summary, point me to every changed line that touches money, deletes or reshapes data, controls access, or sends data outside the app.
- This is a simulation. Points never become money.

## Done means
Tests and typecheck pass where the project has them, and I have opened the page and seen it work.
