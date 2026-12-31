import type { Counted } from "./useCountTo.ts";

// The moving figure is hidden from screen readers; they read the final one, once, with the rest of the header.
export function Count({ counted }: { counted: Counted }) {
  if (!counted.counting) return <>{counted.final}</>;
  return (
    <span className="brt-count" data-final={counted.final ?? ""} data-testid="counting">
      <span aria-hidden="true">{counted.shown}</span>
      <span className="sr-only">{counted.final}</span>
    </span>
  );
}
