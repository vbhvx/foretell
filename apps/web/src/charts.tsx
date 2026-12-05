/**
 * Two small SVG charts. Single series each (so no legend box; the title names it), recessive
 * grid, 2px line, 8px markers, hover tooltips. Colours come from CSS tokens (--yes etc).
 */
import { useMemo, useRef, useState } from "react";

const W = 640;
const H = 220;
const PAD = { l: 40, r: 12, t: 12, b: 26 };

export function ProbabilityChart({ points, start, end }: { points: Array<{ ts: number; yes: number }>; start: number; end: number }) {
  const [hover, setHover] = useState<number | null>(null);
  const ref = useRef<SVGSVGElement>(null);
  const x0 = Math.min(start, points[0]?.ts ?? start);
  const x1 = Math.max(end, points[points.length - 1]?.ts ?? end, x0 + 1);
  const sx = (t: number) => PAD.l + ((t - x0) / (x1 - x0)) * (W - PAD.l - PAD.r);
  const sy = (p: number) => PAD.t + (1 - p / 100) * (H - PAD.t - PAD.b);
  const path = useMemo(() => {
    if (!points.length) return "";
    let d = `M${sx(points[0]!.ts)},${sy(points[0]!.yes)}`;
    for (let i = 1; i < points.length; i++) d += ` H${sx(points[i]!.ts)} V${sy(points[i]!.yes)}`;
    return d + ` H${sx(x1)}`; // hold the last price to the end of the range
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [points, x0, x1]);
  if (!points.length) return <div className="empty">No trades yet. The line starts at the first trade.</div>;
  const onMove = (e: React.PointerEvent) => {
    const r = ref.current!.getBoundingClientRect();
    const x = ((e.clientX - r.left) / r.width) * W;
    let best = 0;
    for (let i = 0; i < points.length; i++) if (Math.abs(sx(points[i]!.ts) - x) < Math.abs(sx(points[best]!.ts) - x)) best = i;
    setHover(best);
  };
  const h = hover === null ? null : points[hover]!;
  return (
    <div className="chart" onPointerLeave={() => setHover(null)}>
      <svg ref={ref} viewBox={`0 0 ${W} ${H}`} role="img" aria-label="Implied probability of YES over time, from trade prices" onPointerMove={onMove}>
        {[0, 25, 50, 75, 100].map((p) => (
          <g key={p}>
            <line x1={PAD.l} x2={W - PAD.r} y1={sy(p)} y2={sy(p)} stroke="var(--line)" strokeWidth={1} />
            <text x={PAD.l - 8} y={sy(p) + 4} textAnchor="end" fontSize={11} fill="var(--muted)">
              {p}%
            </text>
          </g>
        ))}
        <text x={PAD.l} y={H - 6} fontSize={11} fill="var(--muted)">
          {new Date(x0).toISOString().slice(5, 16).replace("T", " ")}
        </text>
        <text x={W - PAD.r} y={H - 6} fontSize={11} fill="var(--muted)" textAnchor="end">
          {new Date(x1).toISOString().slice(5, 16).replace("T", " ")} UTC
        </text>
        <path d={path} fill="none" stroke="var(--yes)" strokeWidth={2} strokeLinejoin="round" />
        {h && (
          <g>
            <line x1={sx(h.ts)} x2={sx(h.ts)} y1={PAD.t} y2={H - PAD.b} stroke="var(--muted)" strokeWidth={1} />
            <circle cx={sx(h.ts)} cy={sy(h.yes)} r={4} fill="var(--yes)" stroke="var(--surface)" strokeWidth={2} />
          </g>
        )}
      </svg>
      {h && (
        <div className="tip" style={{ left: `${(sx(h.ts) / W) * 100}%`, top: 0, transform: sx(h.ts) > W / 2 ? "translateX(-105%)" : "translateX(8px)" }}>
          <b className="num">{h.yes}%</b> YES · {new Date(h.ts).toISOString().slice(5, 16).replace("T", " ")} UTC
        </div>
      )}
    </div>
  );
}

export interface Bin {
  lo: number;
  hi: number;
  n: number;
  meanForecast: number | null;
  observedRate: number | null;
}

export function CalibrationChart({ bins }: { bins: Bin[] }) {
  const [hover, setHover] = useState<Bin | null>(null);
  const S = 300;
  const P = 34;
  const s = (v: number) => P + v * (S - P - 10);
  const sy = (v: number) => S - P - v * (S - P - 10) + 0;
  const used = bins.filter((b) => b.n > 0 && b.meanForecast !== null);
  return (
    <div className="chart" style={{ maxWidth: 380 }} onPointerLeave={() => setHover(null)}>
      <svg viewBox={`0 0 ${S} ${S}`} role="img" aria-label="Calibration: forecast probability against how often YES happened">
        {[0, 0.5, 1].map((v) => (
          <g key={v}>
            <line x1={s(0)} x2={s(1)} y1={sy(v)} y2={sy(v)} stroke="var(--line)" />
            <text x={P - 6} y={sy(v) + 4} fontSize={11} textAnchor="end" fill="var(--muted)">
              {v * 100}%
            </text>
            <text x={s(v)} y={S - P + 16} fontSize={11} textAnchor="middle" fill="var(--muted)">
              {v * 100}%
            </text>
          </g>
        ))}
        <line x1={s(0)} y1={sy(0)} x2={s(1)} y2={sy(1)} stroke="var(--muted)" strokeDasharray="4 4" />
        {used.map((b) => (
          <circle
            key={b.lo}
            cx={s(b.meanForecast!)}
            cy={sy(b.observedRate!)}
            r={Math.min(10, 4 + Math.sqrt(b.n) * 1.5)}
            fill="var(--yes)"
            stroke="var(--surface)"
            strokeWidth={2}
            tabIndex={0}
            onPointerEnter={() => setHover(b)}
            onFocus={() => setHover(b)}
            onBlur={() => setHover(null)}
          />
        ))}
        <text x={s(0.5)} y={S - 2} fontSize={11} textAnchor="middle" fill="var(--muted)">
          forecast
        </text>
      </svg>
      {hover && (
        <div className="tip" style={{ left: `${(s(hover.meanForecast!) / S) * 100}%`, top: `${(sy(hover.observedRate!) / S) * 100}%`, transform: "translate(10px, -120%)" }}>
          {Math.round(hover.lo * 100)}-{Math.round(hover.hi * 100)}%: {hover.n} forecasts, mean {Math.round(hover.meanForecast! * 100)}%, YES {Math.round(hover.observedRate! * 100)}%
        </div>
      )}
    </div>
  );
}
