import { useState, type FormEvent, type ReactNode } from "react";
import { ApiError } from "./api";

export const errText = (e: unknown): string => (e instanceof ApiError ? e.detail ?? e.code : e instanceof Error ? e.message : "Something went wrong.");

export function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label>
      {label}
      {children}
      {hint && <span className="small muted">{hint}</span>}
    </label>
  );
}

export function Msg({ m }: { m: { ok: boolean; text: string } | null }) {
  return m ? (
    <div className={`note ${m.ok ? "ok" : "err"}`} role={m.ok ? "status" : "alert"}>
      {m.text}
    </div>
  ) : null;
}

/** Runs an async action, tracks busy state and shows the outcome. */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const run = async (fn: () => Promise<string | void>) => {
    setBusy(true);
    setMsg(null);
    try {
      const t = await fn();
      if (t) setMsg({ ok: true, text: t });
    } catch (e) {
      setMsg({ ok: false, text: errText(e) });
    } finally {
      setBusy(false);
    }
  };
  const form = (fn: () => Promise<string | void>) => (e: FormEvent) => {
    e.preventDefault();
    void run(fn);
  };
  return { busy, msg, setMsg, run, form };
}

export function PageHead({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <>
      <h1>{title}</h1>
      {children && <p className="muted" style={{ marginTop: 0 }}>{children}</p>}
    </>
  );
}

export const NOTE_NO_MONEY = "Simulation only. Points and plans have no cash value, and no real money moves.";

export function Meter({ label, used, limit }: { label: string; used: number; limit: number }) {
  const pct = Math.min(100, Math.round((used / limit) * 100));
  return (
    <div className="meter">
      <div className="small">
        {label} <span className="muted num">{used.toLocaleString("en-US")} / {limit.toLocaleString("en-US")}</span>
      </div>
      <div className="bar" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} aria-label={label}>
        <i style={{ width: `${pct}%`, background: pct >= 90 ? "var(--bad)" : "var(--accent)" }} />
      </div>
    </div>
  );
}

export const money = (cents: number) => (cents === 0 ? "$0" : `$${(cents / 100).toFixed(cents % 100 ? 2 : 0)}`);
export const dt = (v: string | null) => (v ? new Date(v).toLocaleString("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "n/a");
