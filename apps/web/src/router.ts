import { useEffect, useState } from "react";

export interface Route {
  path: string;
  parts: string[];
  query: URLSearchParams;
}

export function parseHash(h = location.hash): Route {
  const raw = h.replace(/^#/, "") || "/";
  const [path = "/", qs = ""] = raw.split("?");
  return { path: path || "/", parts: path.split("/").filter(Boolean), query: new URLSearchParams(qs) };
}

export function useRoute(): Route {
  const [r, setR] = useState(parseHash());
  useEffect(() => {
    const on = () => setR(parseHash());
    addEventListener("hashchange", on);
    return () => removeEventListener("hashchange", on);
  }, []);
  return r;
}

export const go = (to: string) => {
  location.hash = `#${to}`;
};

/** Only same-app paths are accepted as a post-login destination (no open redirect). */
export const safeNext = (n: string | null): string | null => (n && /^\/[A-Za-z0-9/_-]*(\?[A-Za-z0-9=&%_.-]*)?$/.test(n) && !n.startsWith("//") ? n : null);
