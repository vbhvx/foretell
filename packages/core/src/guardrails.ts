/**
 * Content guardrails for the contract registry (programme P3 rules):
 * - no contentious political markets;
 * - no betting or gambling framing;
 * - no brand names in titles.
 * These are deliberately blunt word lists: a curated registry with a reviewer behind it, not a
 * classifier. A rejected question names the term so the author can rephrase.
 */
const POLITICAL = [
  "election", "elected", "electoral", "president", "presidential", "prime minister", "senate", "senator",
  "congress", "parliament", "referendum", "candidate", "ballot", "vote", "voting", "impeach", "political",
  "party leader", "governor", "campaign", "war", "invasion", "coup", "abortion", "immigration",
];
const GAMBLING = ["bet", "bets", "betting", "wager", "gamble", "gambling", "casino", "jackpot", "payout in cash", "odds-on", "bookie", "sportsbook"];
const BRANDS = ["polymarket", "kalshi", "predictit", "binance", "coinbase", "metamask", "phantom", "palantir", "betfair", "draftkings", "fanduel", "manifold"];

export interface GuardrailHit {
  kind: "political" | "gambling" | "brand";
  term: string;
}

function hits(text: string, words: string[], kind: GuardrailHit["kind"]): GuardrailHit[] {
  const t = ` ${text.toLowerCase().replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ")} `;
  return words.filter((w) => t.includes(` ${w} `)).map((term) => ({ kind, term }));
}

export function checkText(text: string): GuardrailHit[] {
  return [...hits(text, POLITICAL, "political"), ...hits(text, GAMBLING, "gambling"), ...hits(text, BRANDS, "brand")];
}
