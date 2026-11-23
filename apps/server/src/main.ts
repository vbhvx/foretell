/**
 * Foretell server: migrate, rebuild state from the log, serve the API, landing and app, and run
 * the lifecycle timer. SIMULATION: points with no cash value.
 */
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureBot, MM_USER } from "./bootstrap.js";
import { migrate } from "./db/migrate.js";
import { createPool } from "./db/pool.js";
import { buildApp } from "./http/app.js";

const here = dirname(fileURLToPath(import.meta.url));
const env = process.env;
if (!env.DATABASE_URL) {
  console.error("DATABASE_URL is required");
  process.exit(1);
}
const log = (msg: string, data?: Record<string, unknown>) => console.log(JSON.stringify({ level: "info", msg, ...data }));

const pool = createPool(env.DATABASE_URL, Number(env.PG_POOL ?? 10));
await migrate(pool);
const app = await buildApp({
  pool,
  adminToken: env.ADMIN_TOKEN,
  rateLimitPerMinute: Number(env.RATE_LIMIT_PER_MIN ?? 600),
  accountsPerHourPerIp: Number(env.ACCOUNTS_PER_HOUR ?? 30),
  account: { authPerMinute: Number(env.AUTH_PER_MIN ?? 30), appUrl: env.APP_URL },
  writer: { log },
  scheduler: {
    everyMs: Number(env.TICK_MS ?? 5000),
    retryMs: Number(env.RETRY_MS ?? 60_000),
    mm: env.MM === "off" ? null : { userId: MM_USER, halfSpread: Number(env.MM_HALF_SPREAD ?? 2), size: Number(env.MM_SIZE ?? 25), refreshMs: Number(env.MM_REFRESH_MS ?? 30_000) },
    log,
  },
  webRoot: env.WEB_ROOT ?? join(here, "../../web/dist"),
  logger: env.LOG_REQUESTS === "1",
});
await ensureBot(app.writer);
const port = Number(env.PORT ?? 8686);
await app.fastify.listen({ port, host: env.HOST ?? "127.0.0.1" });
log("listening", { port, seq: app.writer.machine.seq, recovery: app.writer.lastRecovery });

let stopping = false;
for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, async () => {
    if (stopping) return;
    stopping = true;
    await app.close();
    await pool.end();
    process.exit(0);
  });
}
