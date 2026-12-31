// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Preset, Project, Run, RunTemplate, Settings } from "@brt/protocol";
import { followUpHref } from "../../route.ts";
import { machine, run } from "../../testing/fixtures.ts";
import { renderWithFeed } from "../../testing/render.tsx";
import { FollowUpAction, FollowUpLinks } from "./FollowUp.tsx";
import { NewRunPage } from "../new-run/NewRun.tsx";
import { PrStatus } from "../shared/PrState.tsx";

const posts: Record<string, unknown>[] = [];
beforeEach(() => {
  posts.length = 0;
  localStorage.clear();
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    if (String(url) === "/api/runs") posts.push(JSON.parse(String(init.body)) as Record<string, unknown>);
    return new Response(JSON.stringify(run({ id: "new1" })), { status: 200 });
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.location.hash = "";
});

const delivered = (over: Partial<Run> = {}): Run =>
  run({ id: "r1", kind: "ticket", repo: "web", state: "delivered", ticket: { number: 12 }, ticket_title: "Add <b>a</b> flag", branch: "feature/GH-12-b", pr_url: "https://github.com/o/web/pull/7", pr_state: "open", ...over });
const able = machine({ repos: ["solar", "web"], capabilities: ["ticket", "remote_branch_start"] });
const field = (id: string) => document.getElementById(id) as HTMLInputElement;
const start = () => screen.getByRole("button", { name: /^(Start|Queue)/ }) as HTMLButtonElement;

describe("the button on a delivered run", () => {
  it("is there for a ticket run on one repo, however it was delivered, and nowhere else", () => {
    for (const over of [{}, { delivered_by: "auto" as const }, { pr_state: "merged" as const }]) {
      renderWithFeed(<FollowUpAction run={delivered(over)} />, {});
      expect(screen.getByTestId("follow-up").getAttribute("href")).toBe("#/new?ticket=12&ticket_repo=web&follow_up=r1");
      cleanup();
    }
    for (const over of [{ state: "to_evaluate" as const }, { workspace: "work" }, { kind: "prompt" as const }]) {
      renderWithFeed(<FollowUpAction run={delivered(over)} />, {});
      expect(screen.queryByTestId("follow-up")).toBeNull();
      cleanup();
    }
  });
});

describe("the form of a follow-up run", () => {
  const open = (source: Run | null = delivered(), machines = [able], settings?: Settings) => {
    window.location.hash = followUpHref(delivered(), "r1");
    renderWithFeed(<NewRunPage />, { machines, runs: source === null ? [] : [source], ...(settings === undefined ? {} : { settings }) });
  };

  it("has the repo and the ticket, and asks the person for the instructions, which have the focus", async () => {
    open();
    expect(field("new-run-repo").value).toBe("web");
    expect(field("new-run-issue").value).toBe("12");
    expect(field("new-run-instructions").value).toBe("");
    expect(document.activeElement).toBe(field("new-run-instructions"));
    const note = screen.getByTestId("follow-up-note").textContent;
    expect(note).toContain("Follow-up of #12 Add <b>a</b> flag");
    expect(note).toContain("Write under Instructions what the run must do");
    expect(note).toContain("updates the same pull request");
    expect(start().disabled).toBe(true);
    expect(screen.getByTestId("start-blocked").textContent).toBe("Write what the follow-up run must do.");
    fireEvent.change(field("new-run-instructions"), { target: { value: "Rename the flag." } });
    fireEvent.click(start());
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).toMatchObject({ repo: "web", ticket_number: 12, instructions: "Rename the flag.", follow_up_of: "r1" });
    expect(posts[0]).not.toHaveProperty("branch");
  });

  it("says what happens when the change request is merged", () => {
    open(delivered({ pr_state: "merged" }));
    expect(screen.getByTestId("follow-up-note").textContent).toContain("is merged already, so the delivery opens a new one");
  });

  it("says that a reverted change does not come back, only for a delivery that was reverted", () => {
    const revert = (state: NonNullable<Run["revert"]>["state"]): Partial<Run> => ({ pr_state: "merged", revert: { state, attempt: 1, requested_at: "2026-12-24T10:00:00.000Z", requested_by: { login: "0123abcd" }, merge_commit: "c".repeat(40), branch: "chore/GH-12-revert-ccccccc" } });
    const text = "the reverted change does not come back when you continue its old branch";
    open(delivered(revert("merged")));
    expect(screen.getByTestId("follow-up-note").textContent).toContain(text);
    cleanup();
    // Checked with git: the commits of a squash merge are not in the history of the default branch.
    open(delivered({ ...revert("merged"), merge: { state: "merged", delivered_commit: "d".repeat(40), method: "squash", since: "2026-12-24T09:00:00.000Z", commit: "c".repeat(40) } }));
    expect(screen.getByTestId("follow-up-note").textContent).toContain("the reverted change comes back when you continue its old branch");
    for (const over of [{}, { pr_state: "merged" as const }, revert("open"), revert("waiting"), revert("failed")]) {
      cleanup();
      open(delivered(over));
      expect(screen.getByTestId("follow-up-note").textContent).toContain("Add <b>a</b> flag");
      expect(screen.getByTestId("follow-up-note").textContent).not.toContain("reverted");
    }
  });

  it("is no follow-up run any more for another ticket", async () => {
    open();
    fireEvent.change(field("new-run-issue"), { target: { value: "13" } });
    expect(screen.getByTestId("follow-up-note").textContent).toContain("no longer a follow-up run");
    fireEvent.click(start());
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0]).not.toHaveProperty("follow_up_of");
  });

  it("says that it waits when only an older runner has the repo", () => {
    open(delivered(), [machine({ repos: ["solar", "web"], capabilities: ["ticket"] })]);
    expect(document.body.textContent).toContain("No machine that can do follow-up runs (a newer runner) has the repo web");
  });

  describe("with presets", () => {
    const own: Preset = { id: "own-a1b2", name: "Own", review: true, fix_rounds: 1, review_rounds: 1 };
    const alpha: Project = { id: "alpha-k3f9", name: "Alpha", colour: "blue", repos: ["web"], workspaces: [] };
    const template: RunTemplate = { id: "t1", name: "Own one", kind: "ticket", repo: "web", labels: [], limits: {}, priority: 0, instructions: "Do it.", preset: own.id };
    const saved = (default_preset?: string): Settings => ({ version: 1, repo_limits: {}, templates: [template, { ...template, id: "t2", preset: "gone" }], presets: [own], projects: [{ ...alpha, ...(default_preset === undefined ? {} : { default_preset }) }] });
    const write = (id: string, value: string) => fireEvent.change(field(id), { target: { value } });
    const sent = async () => {
      fireEvent.click(start());
      await waitFor(() => expect(posts).toHaveLength(1));
      return posts[0];
    };

    it("sends the default of the project, or the one the person picks", async () => {
      open(delivered(), [able], saved("quick"));
      write("new-run-instructions", "Rename.");
      expect(await sent()).toMatchObject({ follow_up_of: "r1", preset: "quick" });
      cleanup();
      posts.length = 0;
      open(delivered(), [able], saved("quick"));
      write("new-run-instructions", "Rename.");
      write("new-run-preset", own.id);
      expect(await sent()).toMatchObject({ follow_up_of: "r1", preset: own.id });
    });

    it("uses Full and says so when the default of the project is read-only, and goes back to it for another ticket", async () => {
      open(delivered(), [able], saved("verify"));
      expect((field("new-run-preset") as unknown as HTMLSelectElement).options[0]?.textContent).toBe("Default: Full");
      expect(screen.getByTestId("preset-field").textContent).toContain("A follow-up run changes code, so “Full” is used.");
      expect(screen.getByTestId("follow-up-note").textContent).toContain("Follow-up of");
      write("new-run-instructions", "Rename.");
      write("new-run-issue", "13");
      expect((field("new-run-preset") as unknown as HTMLSelectElement).options[0]?.textContent).toBe("Default of Alpha: Verify only");
      write("new-run-issue", "12");
      const body = await sent();
      expect(body).toMatchObject({ follow_up_of: "r1" });
      expect(body).not.toHaveProperty("preset");
      expect(body).not.toHaveProperty("mode");
    });

    it("is an ordinary run without the link when the person picks Verify only, and the form says so", async () => {
      open(delivered(), [able], saved());
      write("new-run-preset", "verify");
      expect(screen.getByTestId("follow-up-note").textContent).toContain("no longer a follow-up run");
      const body = await sent();
      expect(body).toMatchObject({ mode: "verify" });
      expect(body).not.toHaveProperty("follow_up_of");
      expect(body).not.toHaveProperty("preset");
    });

    it("keeps the link with a template, and asks for the instructions before a deleted preset", async () => {
      open(delivered(), [able], saved("verify"));
      const pick = (id: string) => fireEvent.change(screen.getByLabelText("Template"), { target: { value: id } });
      pick("t2");
      write("new-run-instructions", "");
      expect(screen.getByTestId("start-blocked").textContent).toBe("Write what the follow-up run must do.");
      write("new-run-instructions", "Rename.");
      expect(screen.getByTestId("start-blocked").textContent).toBe("Pick the preset of this run.");
      pick("t1");
      // The issue of the link stays, because a template has none.
      expect(await sent()).toMatchObject({ follow_up_of: "r1", preset: own.id, instructions: "Do it." });
    });
  });

  it("is a plain form when the run of the link cannot be followed up", () => {
    open(delivered({ state: "discarded" }));
    expect(screen.queryByTestId("follow-up-note")).toBeNull();
  });
});

describe("the links between the runs", () => {
  it("are on both pages", () => {
    const next = run({ id: "r2", kind: "ticket", repo: "web", state: "running", ticket: { number: 12 }, follow_up_of: "r1" });
    const runs = [delivered(), next];
    renderWithFeed(<FollowUpLinks run={next} />, { runs });
    expect(screen.getByRole("link", { name: "#12 Add <b>a</b> flag" }).getAttribute("href")).toBe("#/runs/r1");
    cleanup();
    renderWithFeed(<FollowUpLinks run={delivered()} />, { runs });
    expect(screen.getByTestId("follow-up-links").textContent).toContain("Follow-up run");
    expect(screen.getByRole("link").getAttribute("href")).toBe("#/runs/r2");
    cleanup();
    renderWithFeed(<FollowUpLinks run={delivered()} />, { runs: [delivered()] });
    expect(screen.queryByTestId("follow-up-links")).toBeNull();
  });
});

describe("a conflict", () => {
  it("is solved on the forge: the run page says so with a link, the card does not", () => {
    const now = Date.now();
    const conflict = delivered({ pr_look: ["conflict"], pr_facts: { mergeable: "conflict" } });
    renderWithFeed(<PrStatus run={conflict} now={now} />, {});
    expect(screen.getByTestId("conflict-help").textContent).toContain("A follow-up run cannot merge the default branch into this branch.");
    expect(screen.getByRole("link").getAttribute("href")).toBe("https://github.com/o/web/pull/7");
    cleanup();
    renderWithFeed(<PrStatus run={conflict} now={now} showChecked={false} />, {});
    expect(screen.queryByTestId("conflict-help")).toBeNull();
    cleanup();
    renderWithFeed(<PrStatus run={delivered({ pr_look: ["conflict"], pr_facts: {}, pr_url: "javascript:alert(1)" })} now={now} />, {});
    expect(screen.queryByRole("link")).toBeNull();
  });
});
