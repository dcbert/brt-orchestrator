import { still } from "./flight.ts";

// To a part of the page, with an entry for the back button. The browser would jump, and then nobody sees the half cent
// on its way.
export function goTo(id: string, smooth = false) {
  const part = document.getElementById(id);
  history.replaceState({ scrollPosition: scrollY }, "");
  history.pushState({}, "", `#${id}`);
  part?.scrollIntoView({ behavior: smooth && !still() ? "smooth" : "auto" });
  part?.querySelector<HTMLElement>("h2")?.focus({ preventScroll: true });
}
