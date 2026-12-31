// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { DiffLine, FileDiff } from "../../transcript/diff.ts";
import { DiffView } from "./DiffView.tsx";

afterEach(cleanup);

// `total` rows of which the named ones are added.
const diff = (total: number, ...added: number[]): FileDiff => ({
  path: "f.txt",
  title: "",
  added: added.length,
  removed: 0,
  numbered: false,
  lines: Array.from({ length: total }, (_, i): DiffLine => ({ kind: added.includes(i + 1) ? "add" : "ctx", text: added.includes(i + 1) ? `change ${i + 1}` : `row ${i + 1}`, line: i + 1 })),
});
const shown = () => [...document.querySelectorAll('tr[data-line="add"]')].map((r) => r.textContent?.match(/change \d+/)?.[0]);

describe("a long diff that is not a page of its own", () => {
  it("folds before it cuts, so changes at the start, after row 400 and at the end are on the page", () => {
    for (const split of [false, true]) {
      render(<DiffView diffs={[diff(5000, 1, 3000, 5000)]} fold split={split} />);
      expect(document.querySelectorAll("tr[data-line]").length).toBeLessThan(30);
      expect([...document.querySelectorAll('tr[data-line="add"]')]).toHaveLength(3);
      expect(screen.queryByRole("button", { name: /more lines/ })).toBeNull();
      cleanup();
    }
  });

  it("keeps the rows after an opened fold", () => {
    render(<DiffView diffs={[diff(5000, 1, 3000)]} fold />);
    fireEvent.click(screen.getByRole("button", { name: "Show 2992 unchanged lines" }));
    expect(shown()).toEqual(["change 1", "change 3000"]);
  });

  it("says how many changed lines it left out, without folds", () => {
    render(<DiffView diffs={[diff(900, 1, 401, 900)]} />);
    expect(shown()).toEqual(["change 1"]);
    fireEvent.click(screen.getByRole("button", { name: "Show 500 more lines, 2 of them added or removed" }));
    expect(shown()).toEqual(["change 1", "change 401", "change 900"]);
  });

  it("says it too when the changes are too many even folded", () => {
    const many = Array.from({ length: 100 }, (_, i) => i * 20 + 10);
    render(<DiffView diffs={[diff(2000, ...many)]} fold />);
    const more = screen.getByRole("button", { name: /more lines, \d+ of them added or removed/ });
    expect(shown().length).toBeLessThan(100);
    fireEvent.click(more);
    expect(shown()).toHaveLength(100);
  });
});
