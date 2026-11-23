/** Simulated plans. Limits are usage limits only (not feature gates). Prices are simulated and never charged. */
export type PlanKey = "free" | "analyst" | "desk";
export type Metric = "orders" | "forecasts" | "apiRequests" | "apiKeys";

export interface Plan {
  key: PlanKey;
  name: string;
  priceCents: number;
  blurb: string;
  /** Per calendar month (UTC), except apiKeys which is a standing count. */
  limits: Record<Metric, number>;
}

export const PLANS: Record<PlanKey, Plan> = {
  free: { key: "free", name: "Free", priceCents: 0, blurb: "Learn the market with the starter allowance.", limits: { orders: 200, forecasts: 50, apiRequests: 5_000, apiKeys: 2 } },
  analyst: { key: "analyst", name: "Analyst", priceCents: 900, blurb: "For regular forecasters and small experiments.", limits: { orders: 2_000, forecasts: 500, apiRequests: 50_000, apiKeys: 10 } },
  desk: { key: "desk", name: "Desk", priceCents: 2900, blurb: "Bots and research desks that call the API a lot.", limits: { orders: 20_000, forecasts: 5_000, apiRequests: 500_000, apiKeys: 50 } },
};
export const PLAN_ORDER: PlanKey[] = ["free", "analyst", "desk"];
export const isPlanKey = (v: unknown): v is PlanKey => typeof v === "string" && v in PLANS;
export const METRIC_LABEL: Record<Metric, string> = { orders: "Orders placed", forecasts: "Forecasts filed", apiRequests: "API requests", apiKeys: "API keys" };
export const period = (ms = Date.now()): string => new Date(ms).toISOString().slice(0, 7);
export const withinLimit = (plan: PlanKey, metric: Metric, current: number): boolean => current < PLANS[plan].limits[metric];

export const HELP_ARTICLES = [
  { id: "points", title: "What are points?", body: "Points are a simulation currency. You get 1,000 when you sign up. They have no cash value and cannot be bought, sold, withdrawn or transferred. Plans and billing here are simulated too and never change your points." },
  { id: "trade", title: "How do I trade YES and NO shares?", body: "Open a market, pick YES or NO, choose a limit or market order, and submit. A share of the correct answer pays 1 point at settlement. You can also mint a complete set (one YES plus one NO) for 1 point." },
  { id: "resolution", title: "How does a contract resolve?", body: "After close and a finality window, the resolver reads the named public source once, stores the payload and its SHA-256 hash, and computes the outcome. If the source cannot answer by the deadline, the contract is void and every share refunds." },
  { id: "dispute", title: "How do I dispute a resolution?", body: "While the dispute window is open, open the contract and use Open a dispute. Give a reason of at least ten characters. While a dispute is open nothing is paid; a curator upholds the result or voids the contract." },
  { id: "forecast", title: "What is a forecast and how is it scored?", body: "A forecast is a probability you file for a contract. It is hash-chained and time-stamped by the server. After settlement your last forecast before close is scored with the Brier score." },
  { id: "apikey", title: "How do I create an API key?", body: "Verify your email, then open Security and create a key. It starts with ftsim_ and is shown once. Send it as Authorization: Bearer <key>. Keys stop working if you deactivate or delete the account." },
  { id: "2fa", title: "How do I turn on two-factor sign-in?", body: "Open Security, choose Set up authenticator, scan the secret in an authenticator app and enter a code. Save the recovery codes: each works once. If your email is verified you can also receive a 6-digit code by email." },
  { id: "password", title: "I forgot my password", body: "Use Forgot password on the login page. If an account exists you receive a reset link that works once for one hour. Resetting signs you out everywhere." },
  { id: "billing", title: "Is billing real?", body: "No. Free, Analyst and Desk are simulated. No money moves, cards are simulated and only a brand and last four digits are kept. Plans only change usage limits such as orders and API requests per month." },
  { id: "delete", title: "How do I delete or deactivate my account?", body: "Open Settings. Deactivating keeps your data and stops API keys; logging in again offers reactivation. Deleting removes your name, sign-in and keys for good. Past trades stay in the ledger under an anonymous id so market totals do not change." },
];
