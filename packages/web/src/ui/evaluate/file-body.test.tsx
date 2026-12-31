// @vitest-environment jsdom
import { splitPatch, type DiffFile, type FileReadResult } from "@brt/protocol";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FileDiffBody } from "./file-body.tsx";

const lines = (n: number, changed: Record<number, string> = {}) => Array.from({ length: n }, (_, i) => changed[i + 1] ?? `line ${i + 1}`).join("\n") + "\n";
const PATCH = "diff --git a/f.txt b/f.txt\n--- a/f.txt\n+++ b/f.txt\n@@ -19,7 +19,7 @@\n line 19\n line 20\n line 21\n-line 22\n+changed\n line 23\n line 24\n line 25\n";
const FILE: DiffFile = { path: "f.txt", status: "modified", added: 1, removed: 1, binary: false };
const OK: FileReadResult = { status: "ok", tree: "t1", old: lines(40), new: lines(40, { 22: "changed" }), redacted: 0 };

function show(answer: FileReadResult, { file = FILE, patch = PATCH, complete = true } = {}) {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(JSON.stringify(answer)));
  vi.stubGlobal("fetch", fetch);
  const block = { ...(splitPatch(patch)[0] as NonNullable<ReturnType<typeof splitPatch>[number]>), anchor: "p-file-0" };
  render(
    <QueryClientProvider client={new QueryClient()}>
      <FileDiffBody block={block} file={file} source={{ runId: "r1", tree: "t1" }} complete={complete} tall />
    </QueryClientProvider>,
  );
  return fetch;
}

const rows = () => [...document.querySelectorAll("tr[data-line]")];
const patchOnly = async () => {
  await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
  expect(rows()).toHaveLength(8);
  expect(screen.queryByRole("button", { name: "Show whole file" })).toBeNull();
};

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe("the diff of a file of the evaluation", () => {
  it("folds the unchanged lines, opens one fold with the focus on its first line, and then the whole file", async () => {
    const fetch = show(OK);
    fireEvent.click(await screen.findByRole("button", { name: "Show whole file" }));
    expect(rows()).toHaveLength(41);
    expect(document.getElementById("p-file-0-L40")?.textContent).toContain("line 40");
    fireEvent.click(screen.getByRole("button", { name: "Fold unchanged lines" }));
    expect(rows()).toHaveLength(8);
    fireEvent.click(screen.getByRole("button", { name: "Show 18 unchanged lines" }));
    expect(rows()).toHaveLength(26);
    expect(document.activeElement?.textContent).toContain("line 1");
    expect(rows().filter((r) => r.textContent?.includes("removed: "))).toHaveLength(1);
    expect(rows().filter((r) => r.textContent?.includes("added: "))).toHaveLength(1);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(["/api/runs/r1/file?path=f.txt&tree=t1"]);
  });

  it("shows the two versions side by side, keeps the anchors of the lines, and remembers the choice", async () => {
    show(OK);
    await screen.findByRole("button", { name: "Show whole file" });
    fireEvent.click(screen.getByRole("radio", { name: "Side by side" }));
    const changed = document.getElementById("p-file-0-L22");
    expect(changed?.textContent).toContain("line 22");
    expect(changed?.textContent).toContain("old: removed: ");
    expect(changed?.textContent).toContain("new: added: changed");
    expect(localStorage.getItem("brt.diff-layout")).toBe("split");
    fireEvent.click(screen.getByRole("radio", { name: "One column" }));
  });

  it("starts side by side in a wide window, until the person chooses", async () => {
    vi.resetModules();
    const { FileDiffBody: Fresh } = await import("./file-body.tsx");
    vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
    const page = (file: typeof FILE) => (
      <QueryClientProvider client={new QueryClient()}>
        <Fresh block={{ ...(splitPatch(PATCH)[0] as NonNullable<ReturnType<typeof splitPatch>[number]>) }} file={file} source={undefined} complete tall />
      </QueryClientProvider>
    );
    const checked = (name: string) => screen.getByRole("radio", { name }).getAttribute("aria-checked");
    render(page({ ...FILE, status: "added" }));
    expect(checked("One column")).toBe("true");
    cleanup();
    render(page(FILE));
    expect(checked("Side by side")).toBe("true");
    expect(localStorage.getItem("brt.diff-layout")).toBeNull();
    fireEvent.click(screen.getByRole("radio", { name: "One column" }));
    expect(checked("One column")).toBe("true");
    expect(localStorage.getItem("brt.diff-layout")).toBe("unified");
  });

  it("shows the patch and says why when the file cannot be read, with a second try where that can help", async () => {
    show({ status: "unavailable", reason: "offline", message: "The machine of this run is offline." });
    expect((await screen.findByTestId("no-whole-file")).textContent).toBe("The machine of this run is offline. Only the patch is shown.");
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    await patchOnly();
  });

  it("shows the patch and says so when the file does not hold it", async () => {
    show({ ...OK, new: lines(40, { 22: "changed", 39: "not in the patch" }) } as FileReadResult);
    expect((await screen.findByTestId("file-differs")).textContent).toContain("does not match the patch");
    await patchOnly();
  });

  it("says on how many lines a credential was replaced", async () => {
    show({ ...OK, redacted: 3 } as FileReadResult);
    expect((await screen.findByTestId("file-redacted")).textContent).toContain("the patch is shown as it is");
  });

  it("keeps the text of the patch on its lines, whatever the machine sends there", async () => {
    const hidden = lines(40, { 22: "[redacted]" });
    show({ ...OK, old: lines(40).replace("line 22", "[redacted]"), new: hidden } as FileReadResult);
    await screen.findByTestId("file-from-machine");
    expect(document.getElementById("p-file-0-L22")?.textContent).toContain("added: changed");
    expect(rows().find((r) => r.getAttribute("data-line") === "del")?.textContent).toContain("removed: line 22");
    expect(document.body.textContent).not.toContain("added: [redacted]");
  });

  it("goes back to the patch alone, and to the file again", async () => {
    show(OK);
    fireEvent.click(await screen.findByRole("button", { name: "Show the patch only" }));
    expect(rows()).toHaveLength(8);
    expect(screen.queryByTestId("file-from-machine")).toBeNull();
    expect(screen.queryByRole("button", { name: /unchanged lines|whole file/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show the file around the patch" }));
    expect(screen.getByRole("button", { name: "Show 18 unchanged lines" })).toBeTruthy();
  });

  it("says an unchanged line once to a screen reader, side by side", async () => {
    show(OK);
    await screen.findByRole("button", { name: "Show whole file" });
    fireEvent.click(screen.getByRole("radio", { name: "Side by side" }));
    const cells = [...(document.getElementById("p-file-0-L20")?.querySelectorAll("td") ?? [])];
    const spoken = cells.filter((td) => td.getAttribute("aria-hidden") !== "true").map((td) => [...td.childNodes].filter((n) => !(n instanceof Element && n.getAttribute("aria-hidden") === "true")).map((n) => n.textContent).join(""));
    expect(spoken.join("|")).toBe("|20|line 20");
    fireEvent.click(screen.getByRole("radio", { name: "One column" }));
  });

  it("asks for nothing when the patch is cut, the file is added, or it is binary", async () => {
    for (const over of [{ complete: false }, { file: { ...FILE, status: "added" as const } }, { file: { ...FILE, binary: true } }]) {
      const fetch = show(OK, over);
      expect(rows()).toHaveLength(8);
      expect(fetch).not.toHaveBeenCalled();
      cleanup();
    }
  });

  const notebook = (source: string[], over: object = {}) => JSON.stringify({ cells: [{ cell_type: "code", source, outputs: [], execution_count: 1, metadata: {}, ...over }], metadata: {}, nbformat: 4 });
  const patchOf = (path: string, before: string | null, after: string) =>
    `diff --git a/${path} b/${path}\n--- ${before === null ? "/dev/null" : `a/${path}`}\n+++ b/${path}\n@@ -${before === null ? "0,0" : "1"} +1 @@\n${before === null ? "" : `-${before}\n`}+${after}\n`;
  const cells = () => screen.queryByTestId("notebook-cells");

  it("shows a changed notebook as the text of its cells, says what else changed, and keeps the patch", async () => {
    const old = notebook(["a = 1\n", "b = 2"]);
    const now = notebook(["a = 1\n", "b = 3"], { outputs: [{ text: "<img src=x onerror=alert(1)>" }] });
    show({ status: "ok", tree: "t1", old: `${old}\n`, new: `${now}\n`, redacted: 0 }, { file: { ...FILE, path: "n.ipynb" }, patch: patchOf("n.ipynb", old, now) });
    const shown = await screen.findByTestId("notebook-cells");
    expect(shown.textContent).toContain("b = 3");
    expect(shown.textContent).toContain("Also changed, shown only in the patch below: outputs or run numbers of cells.");
    expect(shown.textContent).not.toContain("onerror");
    expect(document.querySelector("img")).toBeNull();
    expect(document.getElementById("p-file-0-L1")?.textContent).toContain("nbformat");
  });

  it("shows a new notebook from its patch alone, with hidden characters made visible", () => {
    const fetch = show(OK, { file: { ...FILE, path: "n.ipynb", status: "added" }, patch: patchOf("n.ipynb", null, notebook(["x = '\u202Eabc'"])) });
    expect(cells()?.textContent).toContain("x = '\\u202Eabc'");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("shows only the patch of a file that is no notebook inside, and of a cut patch", () => {
    show(OK, { file: { ...FILE, path: "n.ipynb", status: "added" }, patch: patchOf("n.ipynb", null, "{}") });
    expect(cells()).toBeNull();
    expect(document.body.textContent).toContain("cannot be shown as cells");
    cleanup();
    show(OK, { file: { ...FILE, path: "n.ipynb", status: "added" }, patch: patchOf("n.ipynb", null, notebook(["a"])), complete: false });
    expect(cells()).toBeNull();
  });
});
