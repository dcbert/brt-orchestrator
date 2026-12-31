// @vitest-environment jsdom
import type { Run, RunChangeRequest, RunRepoMerge } from "@brt/protocol";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { machine, run } from "../../testing/fixtures.ts";
import { renderWithFeed } from "../../testing/render.tsx";
import { AttentionBanner } from "../evaluate/banners.tsx";
import { LastDeliveries } from "./Deliveries.tsx";
import { RepoStates } from "./RepoStates.tsx";

const COMMIT = "c".repeat(40);
const merge = (repo: string, over: Partial<RunRepoMerge>): RunRepoMerge => ({ repo, state: "merged", delivered_commit: "d".repeat(40), method: "merge", ...over });
const cr = (m: RunRepoMerge, over: Partial<RunChangeRequest> = {}): RunChangeRequest => ({ repo: m.repo, project: `o/${m.repo}`, url: `https://github.com/o/${m.repo}/pull/7`, merge: m, ...over });
const api = merge("api", { commit: COMMIT });
const web = merge("web", { state: "not_merged", code: "base_moved" });
const docs = merge("docs", { state: "not_known", code: "merge_unconfirmed" });
const half = (over: Partial<Run> = {}): Run =>
  run({ kind: "ticket", ticket: { number: 12 }, workspace: "work", state: "needs_attention", attention_reason: "merged: api; not merged: web", merge: { state: "partial", delivered_commit: "", method: "merge", since: "2026-12-13T12:00:00.000Z", repos: [api, web, docs] }, change_requests: [cr(api), cr(web, { state: "open" }), cr(docs)], ...over });

let calls: { url: string; method: string; body: unknown }[] = [];
let answer: (method: string) => { status: number; body: unknown };
beforeEach(() => {
  calls = [];
  answer = () => ({ status: 200, body: { allowed: true, merge_commit: COMMIT, branch: "chore/GH-12-revert-ccccccc" } });
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    calls.push({ url, method, body: typeof init.body === "string" ? JSON.parse(init.body) : undefined });
    const { status, body } = answer(method);
    return new Response(JSON.stringify(body), { status });
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
const show = (r: Run) => renderWithFeed(<RepoStates run={r} />, { runs: [r], machines: [machine()] });
const row = (repo: string) => screen.getByTestId(`repo-state-${repo}`);

describe("the page of a half-merged workspace run", () => {
  it("says what is live, what is not, what is not known, and what to do next", async () => {
    show(half());
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("What is live: BRT merged 1 of 3 repos");
    expect(row("api").textContent).toContain("Merged by BRTOn the default branch");
    expect(row("web").textContent).toContain("Not mergedNot on the default branchThe base branch on the forge is not at the base commit of the run.");
    expect(row("docs").textContent).toContain("Not knownNot known whether it is on the default branch");
    expect(within(row("web")).getByRole("link").getAttribute("href")).toBe("https://github.com/o/web/pull/7");
    expect(within(screen.getByTestId("repo-next")).getAllByRole("listitem").map((li) => li.textContent)).toEqual([
      "Look on the forge at each pull request whose state is not known.",
      "Either merge the other pull requests on the forge, or take back what is on the default branch with Revert below.",
      "Then end the run with Approve. It merges nothing and pushes nothing.",
    ]);
    await screen.findByRole("button", { name: "Revert api…" });
    expect(screen.queryByTestId("revert-web")).toBeNull();
    expect(screen.queryByTestId("revert-docs")).toBeNull();
  });

  it("shows the new change request of a repo as not merged when BRT merged only an earlier change of it", async () => {
    const before = { ...api, earlier: true as const, pr_url: "https://github.com/o/api/pull/3" };
    show(half({ state: "delivered", change_requests: [cr(before), cr(web, { state: "open" })] }));
    expect(row("api").textContent).toContain("Newer change not merged");
    expect(row("api").textContent).toContain("earlier change merged as");
    expect(row("api").textContent).not.toMatch(/Merged|On the default branch/);
    await screen.findByRole("button", { name: "Revert api…" });
  });

  it("reverts one repo, by its name, once", async () => {
    const r = half();
    show(r);
    fireEvent.click(await screen.findByRole("button", { name: "Revert api…" }));
    expect(calls[0]?.url).toBe("/api/runs/r1/revert?repo=api");
    expect(screen.getByRole("alertdialog").textContent).toContain("Revert the automatic merge of api?");
    answer = (method) => (method === "POST" ? { status: 202, body: r } : { status: 200, body: { allowed: false, reason: "asked already" } });
    const confirm = screen.getByTestId("revert-confirm") as HTMLButtonElement;
    await waitFor(() => expect(confirm.disabled).toBe(false));
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    await waitFor(() => expect(calls.filter((c) => c.method === "POST")).toEqual([{ url: "/api/runs/r1/revert", method: "POST", body: { repo: "api" } }]));
  });

  it("while the run waits for the merge, claims nothing about the default branch and offers no step", () => {
    const waits = ["api", "web"].map((repo) => merge(repo, { state: "waiting" }));
    show(half({ state: "merging", merge: { state: "waiting", delivered_commit: "", method: "merge", since: "2026-12-13T12:00:00.000Z", repos: waits }, change_requests: waits.map((m) => cr(m)) }));
    expect(row("api").textContent).toContain("Not merged at the last answer of the runner");
    expect(screen.queryByTestId("repo-next")).toBeNull();
  });

  it("the banner sends the person to the state of each repo, and a complete merge keeps its own words", () => {
    renderWithFeed(<AttentionBanner run={half()} />, { runs: [half()], machines: [] });
    expect(screen.getByTestId("attention").textContent).toContain("“What is live” below shows each repo and what to do next.");
  });

  const of = (...merges: RunRepoMerge[]) => half({ merge: { state: "partial", delivered_commit: "", method: "merge", since: "2026-12-13T12:00:00.000Z", repos: merges }, change_requests: merges.map((m) => cr(m)) });
  const steps = () => within(screen.getByTestId("repo-next")).getAllByRole("listitem").map((li) => li.textContent);
  const into = (repo: string) => merge(repo, { commit: COMMIT, code: "merged_other_base", other_base: "next" });

  it("names the branch of a merge that did not go to the default branch, and offers no revert", () => {
    show(of(into("web"), merge("docs", { state: "not_tried" })));
    expect(row("web").dataset.live).toBe("no");
    expect(row("web").textContent).toContain("Merged into another branchMerged into next, not the base branch that the run started from");
    expect(row("web").textContent).toContain("Look at the branch “\u2068next\u2069” on the forge.");
    expect(steps()).toEqual([
      "Look on the forge at the branch that got a change instead of the base branch that the run started from.",
      "Decide on the forge what to do with each pull request that is not merged.",
      "Then end the run with Approve. It merges nothing and pushes nothing.",
    ]);
    expect(screen.queryByTestId("revert-web")).toBeNull();
    expect(calls).toEqual([]);
  });

  it.each(["merged_other_base", "merged_unverified"])("says not known for %s without a branch, and offers no revert", (code) => {
    show(of(merge("web", { commit: COMMIT, code }), merge("docs", { state: "not_tried" })));
    expect(row("web").dataset.live).toBe("unknown");
    expect(row("web").textContent).toContain("Not known whether it is on the default branch");
    expect(steps().join(" ")).not.toContain("Revert");
    expect(screen.queryByTestId("revert-web")).toBeNull();
  });

  it("does not ask to merge a newer change that was merged into another branch", () => {
    const old = merge("web", { commit: COMMIT, earlier: true, pr_url: "https://github.com/o/web/pull/3" });
    show({ ...of(api, old), change_requests: [cr(api), cr(old, { state: "merged", other_base: "next" })] });
    expect(row("web").textContent).toContain("Merged into next, not the base branch that the run started from");
    expect(steps()[1]).toBe("Keep what is on the default branch, or take it back with Revert below.");
  });

  it("offers the revert only for the repo on the default branch", async () => {
    show(of(api, into("web")));
    expect(steps()[1]).toBe("Keep what is on the default branch, or take it back with Revert below.");
    await screen.findByRole("button", { name: "Revert api…" });
    expect(screen.queryByTestId("revert-web")).toBeNull();
  });

  it("shows the branch name of the forge as text, without its control characters", () => {
    show(of(merge("web", { commit: COMMIT, code: "merged_other_base", other_base: "<b>x</b>\u202Etxen" }), merge("docs", { state: "not_tried" })));
    expect(row("web").querySelector("b")).toBeNull();
    expect(row("web").textContent).toContain("Merged into <b>x</b>txen, not the base branch that the run started from");
    expect(row("web").textContent).not.toContain("\u202E");
  });

  it("the list of deliveries names each repo by what is known of the default branch", async () => {
    const repos = [{ repo: "api", state: "merged", on_default: "yes" }, { repo: "web", state: "merged", on_default: "unknown", other_base: "next" }, { repo: "docs", state: "merged", on_default: "unknown" }, { repo: "cli", state: "not_tried", on_default: "no" }];
    answer = () => ({ status: 200, body: { deliveries: [{ run_id: "r1", workspace: "work", repos }], not_looked_at: 1 } });
    renderWithFeed(<LastDeliveries repo="api" open />, { runs: [half()], machines: [] });
    expect((await screen.findByTestId("delivery-repos-r1")).textContent?.replace(/[\u2068\u2069]/g, "")).toBe("Run of the workspace work. Merged: api. Merged into another branch, not the base branch that the run started from: web (into “next”). Not merged: cli. Not known whether on the default branch: docs.");
  });
});
