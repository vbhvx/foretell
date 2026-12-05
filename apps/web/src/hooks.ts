import { useEffect, useState } from "react";
import { ApiError } from "./api";

/** Re-render every few seconds so prices and countdowns stay fresh. */
export function usePoll<T>(load: () => Promise<T>, deps: unknown[], everyMs = 4000): { data: T | null; error: string | null; reload: () => void } {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [n, setN] = useState(0);
  useEffect(() => {
    let live = true;
    const run = () =>
      load().then(
        (d) => live && (setData(d), setError(null)),
        (e) => live && setError(e instanceof ApiError ? e.message : "Could not reach the server."),
      );
    void run();
    const t = setInterval(run, everyMs);
    return () => {
      live = false;
      clearInterval(t);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, n]);
  return { data, error, reload: () => setN((x) => x + 1) };
}

