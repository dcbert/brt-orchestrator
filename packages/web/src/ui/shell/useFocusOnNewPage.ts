import { useEffect, useRef } from "react";
import { useAuth } from "../shared/useAuth.ts";

export function focusPageTitle(): void {
  const page = document.getElementById("page");
  const title = page?.querySelector<HTMLElement>("h1");
  if (title && !title.hasAttribute("tabindex")) title.tabIndex = -1;
  (title ?? page)?.focus({ preventScroll: true });
}

// The control that led to another page is often gone with the old one, and the focus with it: a keyboard would start at
// the top again, and a screen reader would say nothing. Then the title of the new page takes the focus. A focus that
// still is somewhere stays there, and so does the start of a page that the browser just loaded.
export function useFocusOnNewPage(place: string, shown: boolean): void {
  const { loggedInHere = false } = useAuth();
  const last = useRef<string | null>(loggedInHere ? "login" : null);
  useEffect(() => {
    if (!shown) return;
    const before = last.current;
    last.current = place;
    if (before === null || before === place) return;
    if (document.activeElement === null || document.activeElement === document.body) focusPageTitle();
  }, [place, shown]);
}
