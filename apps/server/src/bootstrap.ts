import { POINT, type Foretell } from "@foretell/core";
import type { Writer } from "./writer.js";

export const MM_USER = "mm-spreadcraft";

/** Make sure the Spreadcraft bot account exists (simulated points, like every account). */
export async function ensureBot(w: Writer): Promise<void> {
  const m: Foretell = w.machine;
  if (m.user(MM_USER)) return;
  const r = await w.submit({ type: "RegisterUser", userId: MM_USER, kind: "bot", grant: 5_000_000 * POINT }, { user: { name: "Spreadcraft bot", apiKeyHash: null } });
  if (!r.ok && r.code !== "USER_EXISTS") throw new Error(`bot registration failed: ${r.code}`);
}
