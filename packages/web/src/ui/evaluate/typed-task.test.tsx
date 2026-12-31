// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CHANGE_READ_REASONS, TYPED_TASK, type EvidencePack, type Run } from "@brt/protocol";
import { machine, run } from "../../testing/fixtures.ts";
import { renderWithFeed } from "../../testing/render.tsx";
import { RunView } from "../run/RunView.tsx";

let pack: EvidencePack;
let sent: unknown[] = [];

const typedRun = (over: Partial<Run> = {}): Run =>
  run({ kind: "ticket", prompt: undefined, task: { title: "Add a greeting", text: "Say hello." }, ticket_title: "Add a greeting", stage: "evaluate", state: "to_evaluate", ...over });

const basePack = (over: Partial<EvidencePack> = {}): EvidencePack => ({
  run_id: "r1",
  ticket: { repo: "local/solar", title: "Add a greeting", body: "Say hello." },
  branch: "feature/add-a-greeting-r1",
  base_sha: "abcdef0123456789abcdef0123456789abcdef01",
  base_date: "2026-12-20",
  gates_configured: true,
  gates_passed: true,
  rounds: [],
  tree: "abc1234def5678",
  changed_during_gates: [],
  fix_rounds: 0,
  report_problems: [],
  report_problem_details: [],
  policy_denials: [],
  commit_title: "feat: add a greeting",
  ...over,
});

const clock = { now: 0 };
beforeEach(() => {
  sent = [];
  pack = basePack();
  vi.spyOn(performance, "now").mockImplementation(() => (clock.now += 1000));
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("min-"), addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    if (url === "/api/runs/r1/evidence") return new Response(JSON.stringify(pack), { status: 200 });
    if (url === "/api/runs/r1/evaluate") {
      sent.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify(typedRun({ state: "delivering" })), { status: 202 });
    }
    return new Response(JSON.stringify({ error: "not set" }), { status: 404 });
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function open(r: Run) {
  renderWithFeed(<RunView runId="r1" tab="evaluate" tabChosen />, { runs: [r], machines: [machine({ capabilities: ["ticket", TYPED_TASK] })] });
  await screen.findByTestId("verdict-strip");
  const link = screen.queryByRole("button", { name: "Go to the decision" });
  if (link) fireEvent.click(link);
}

describe("the evaluation of a run with a typed task", () => {
  it("says which commit it starts from and that nothing was fetched", async () => {
    await open(typedRun());
    const decision = await screen.findByTestId("decision");
    expect(decision.textContent).toContain("from abcdef0, a commit of 2026-12-20. Nothing was fetched");
  });

  it("asks about a credential of the change before it sends the approval, and says where it would go", async () => {
    pack = basePack({ credentials: { found: [{ path: "src/config.js", line: 3, kind: "GitHub token" }] } });
    await open(typedRun());
    fireEvent.click(screen.getByRole("button", { name: "Approve and keep" }));
    const yes = await screen.findByRole("button", { name: "Yes, approve and keep" });
    const question = yes.closest<HTMLElement>('[role="dialog"], [role="alertdialog"]') ?? document.body;
    expect(within(question).getAllByText(/src\/config\.js/).length).toBeGreaterThan(0);
    expect(document.body.textContent).not.toContain("sends it to the remote");
    expect(sent).toEqual([]);
    fireEvent.click(yes);
    await waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).toMatchObject({ decision: "approve", tree: "abc1234def5678" });
  });

  it("gives the file and the commands after the approval", async () => {
    pack = basePack({ kept: { file: "add-a-greeting-r1.patch", bytes: 1500, branch: "feature/add-a-greeting-r1", base_sha: "abcdef0123456789abcdef0123456789abcdef01" } });
    await open(typedRun({ state: "delivered" }));
    const panel = await screen.findByTestId("kept-change");
    expect(panel.textContent).toContain("no branch of the repo changed");
    expect(panel.textContent).toContain("git switch -c feature/add-a-greeting-r1 abcdef0123456789abcdef0123456789abcdef01");
    expect(panel.textContent).toContain("git am --keep-cr --whitespace=nowarn add-a-greeting-r1.patch");
    expect(panel.textContent).toContain("of 2026-12-20");
    expect(within(panel).getByRole("button", { name: "Download the change" })).toBeTruthy();
  });

  const kept = { file: "add-a-greeting-r1.patch", bytes: 1500, branch: "feature/add-a-greeting-r1", base_sha: "abcdef0123456789abcdef0123456789abcdef01" };
  const button = () => screen.queryByRole("button", { name: "Download the change" });

  it("says until when the file can be downloaded, and nothing of a date without one", async () => {
    pack = basePack({ kept: { ...kept, expires_at: "2099-03-28T12:00:00.000Z" } });
    await open(typedRun({ state: "delivered" }));
    expect((await screen.findByTestId("kept-change")).textContent).toMatch(/You can download it until .*2099/);
    expect(button()).toBeTruthy();
    cleanup();
    pack = basePack({ kept });
    await open(typedRun({ state: "delivered" }));
    expect((await screen.findByTestId("kept-change")).textContent).not.toContain("until");
  });

  it("says that the file may be removed after its date, and still lets the person try", async () => {
    pack = basePack({ kept: { ...kept, expires_at: "2026-12-02T12:00:00.000Z" } });
    await open(typedRun({ state: "delivered" }));
    expect((await screen.findByTestId("kept-change")).textContent).toMatch(/may have removed the file after .*2026/);
    expect(button()).toBeNull();
    expect(screen.getByRole("button", { name: "Try to download" })).toBeTruthy();
  });

  it("says that the worker did not find the file, and keeps the button", async () => {
    pack = basePack({ kept });
    const others = fetch;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => (url === "/api/runs/r1/change" ? new Response(JSON.stringify({ error: CHANGE_READ_REASONS.gone }), { status: 409 }) : others(url, init)));
    await open(typedRun({ state: "delivered" }));
    fireEvent.click(await screen.findByRole("button", { name: "Download the change" }));
    const before = (await screen.findByTestId("kept-not-found")).textContent;
    expect(before).toContain("start a new run");
    expect(before).toContain("same state folder");
    expect(before).not.toContain("after its date");
    expect(button()).toBeTruthy();
    cleanup();
    pack = basePack({ kept: { ...kept, expires_at: "2026-12-02T12:00:00.000Z" } });
    await open(typedRun({ state: "delivered" }));
    fireEvent.click(await screen.findByRole("button", { name: "Try to download" }));
    expect((await screen.findByTestId("kept-not-found")).textContent).toContain("after its date");
  });

  it("says that there is no file, and does not load for ever, when the run ended without one", async () => {
    await open(typedRun({ state: "delivered" }));
    expect(await screen.findByText(/This run has no file of its change/)).toBeTruthy();
    expect(screen.queryByText(/Loading the file/)).toBeNull();
  });
});
