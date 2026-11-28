import { useEffect, useState } from "react";

/** The width from which a session shows Files & changes as a right-hand rail. */
const QUERY = "(min-width: 1280px)";

export function useIsWideDesktop(): boolean {
  const [wide, setWide] = useState(() => {
    if (typeof window === "undefined") return false;
    return window.matchMedia(QUERY).matches;
  });

  useEffect(() => {
    const mql = window.matchMedia(QUERY);
    const handler = (e: MediaQueryListEvent) => setWide(e.matches);
    mql.addEventListener("change", handler);
    return () => mql.removeEventListener("change", handler);
  }, []);

  return wide;
}
