// @vitest-environment jsdom
import type { EvidencePack, Run } from "@brt/protocol";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { machine, run } from "../../testing/fixtures.ts";
import { renderWithFeed } from "../../testing/render.tsx";
import { TryIt, hasTryIt, leftOnRemote } from "./try.tsx";

const ticketRun = (over: Partial<Run> = {}): Run => run({ kind: "ticket", prompt: undefined, state: "to_evaluate", branch: "feature/GH-12", ...over });
const pack = (over: Partial<EvidencePack> = {}): EvidencePack => ({ run_id: "r1", tree: "abc123", latest: { round: 2, passed: true, results: [], verdicts: [] }, ...over }) as unknown as EvidencePack;
const capable = machine({ capabilities: ["ticket", "push_branch"] });
const show = (over: Partial<EvidencePack> = {}, machines = [capable], shown = ticketRun()) => renderWithFeed(<TryIt run={shown} pack={pack(over)} refreshing={false} />, { machines });
const button = () => screen.queryByRole("button", { name: /push/i });
const pushed = [{ tree: "abc123", commit_sha: "0123456789abcdef", at: "2026-12-13T10:00:00.000Z" }];

let sent: { url: string; body: unknown }[] = [];
beforeEach(() => {
  sent = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    sent.push({ url, body: JSON.parse(String(init.body)) });
    return new Response(JSON.stringify(ticketRun()), { status: 202 });
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Try it on your machine", () => {
  it("pushes only after the person read the effects, with the round and tree on the page", async () => {
    show();
    fireEvent.click(screen.getByRole("button", { name: "Push the branch to test it" }));
    expect(screen.getByRole("alertdialog").textContent).toContain("code that no person has approved");
    expect(sent).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Push the branch" }));
    await waitFor(() => expect(sent).toEqual([{ url: "/api/runs/r1/push-branch", body: { round: 2, tree: "abc123" } }]));
  });

  it("warns in the question that the push publishes a credential of the change", () => {
    show({ credentials: { found: [{ path: "src/config.ts", line: 12, kind: "GitHub token" }, { path: "old.ts", line: 3, kind: "npm token", earlier_round: 1 }] } });
    fireEvent.click(screen.getByRole("button", { name: "Push the branch to test it" }));
    const said = screen.getByRole("alertdialog").textContent ?? "";
    expect(said).toContain("src/config.ts, line 12 (GitHub token). The push publishes it.");
    expect(said).not.toContain("old.ts");
  });

  it("shows the commands after a push, and offers another push only for a newer change", () => {
    show({ branch_push: { pushed } });
    expect(screen.getByTestId("pushed").textContent).toContain("git fetch origin feature/GH-12");
    expect(screen.getByTestId("pushed").textContent).toContain("git switch feature/GH-12");
    expect(button()).toBeNull();
    cleanup();
    show({ branch_push: { pushed, old: true } });
    expect(screen.getByTestId("push-old")).toBeTruthy();
    expect(button()?.textContent).toBe("Push the new version");
  });

  it("does not offer the setup of the worker when there is nothing to start", () => {
    show({ try_commands: [{ setup: ["cargo fetch --locked"] }] });
    expect(screen.queryByTestId("try-commands")).toBeNull();
    expect(hasTryIt(ticketRun({ state: "delivered" }), pack({ try_commands: [{ setup: ["cargo fetch"] }] }))).toBe(false);
  });

  it("asks for no commit only while the run can still push the branch", () => {
    const advice = (over: Partial<Run>) => {
      cleanup();
      show({ branch_push: { pushed } }, [capable], ticketRun(over));
      return screen.getByTestId("branch-advice").textContent;
    };
    expect(advice({})).toContain("Do not commit on this branch");
    expect(advice({ state: "delivered", pr_state: "open" })).toBe("This run has ended and pushes nothing more. A commit of yours on this branch goes into the pull request; no gate and no review of this run sees it.");
    expect(advice({ state: "delivered", pr_state: "merged" })).toBe("This run has ended and its pull request is merged. For more work, start from the default branch.");
    expect(advice({ state: "discarded" })).toContain("goes into the branch only");
    expect(advice({ state: "discarded", pr_url: "https://github.com/acme/solar/pull/7", pr_state: "open" })).toContain("goes into the pull request;");
  });

  it("says why there is no button", () => {
    for (const [over, machines, why] of [
      [{}, [machine()], "Update the runner"],
      [{}, [machine({ online: false })], "is offline"],
      [{ branch_push_refusal: "The run has a change request already, so a push would change it before your approval." }, [capable], "has a change request already"],
    ] as const) {
      show(over, [...machines]);
      expect(screen.getByTestId("push-why-not").textContent).toContain(why);
      expect(button()).toBeNull();
      cleanup();
    }
  });

  it("shows a failed push with its reason, and the wait while it runs", () => {
    show({ branch_push: { pushed: [], error: "git push: rejected" } });
    expect(screen.getByRole("alert").textContent).toContain("git push: rejected");
    expect(button()?.textContent).toBe("Try the push again");
    cleanup();
    show({ branch_push: { pushed: [], pushing: true } });
    expect(screen.getByRole("status").textContent).toContain("Pushing the branch");
    expect(button()).toBeNull();
  });

  it("shows the steps of the agent as text only, and never a command for a branch name that is not one of a run", () => {
    show({ report: { summary: "s", open_decisions: [], how_to_try: ["Open <a href=x>this</a> https://example.invalid"] }, branch_push: { pushed } }, [capable], ticketRun({ branch: "main; rm -rf ~" }));
    expect(screen.getByTestId("how-to-try").querySelector("a")).toBeNull();
    expect(screen.queryByText(/git fetch/)).toBeNull();
  });

  it("says that the agent listed nothing, and is not there for a run that delivers nothing", () => {
    show({ try_commands: [{ setup: ["npm ci"], start: "npm run dev" }] });
    expect(screen.getByTestId("how-to-try-none")).toBeTruthy();
    expect(screen.getByTestId("try-commands").textContent).toContain("npm run dev");
    expect(hasTryIt(ticketRun({ mode: "verify" }), pack())).toBe(false);
    expect(hasTryIt(ticketRun({ state: "delivered" }), pack())).toBe(false);
  });

  it("names missing and dropped repos and a result nobody knows", () => {
    show({ branch_push: { pushed: [{ ...pushed[0] as (typeof pushed)[number], repo: "billing" }], missing: ["web-shop"], dropped: ["docs"] } });
    expect(screen.getByTestId("push-missing").textContent).toContain("web-shop");
    expect(screen.getByTestId("push-dropped").textContent).toContain("docs");
    expect(screen.queryByTestId("push-old")).toBeNull();
    expect(button()).not.toBeNull();
    cleanup();
    show({ branch_push: { pushed: [], unknown: true } });
    expect(screen.getByTestId("push-unknown").textContent).toContain("not known");
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("says in the question to discard which branch stays on which remote", () => {
    expect(leftOnRemote(ticketRun(), pack())).toBeUndefined();
    expect(leftOnRemote(ticketRun(), pack({ branch_push: { pushed: [], error: "git push: ! [rejected] (non-fast-forward)" } }))).toBeUndefined();
    expect(leftOnRemote(ticketRun({ repo: "billing" }), pack({ branch_push: { pushed } }))).toBe("The branch feature/GH-12 stays on the remote of billing; BRT deletes nothing.");
    expect(leftOnRemote(ticketRun(), pack({ branch_push: { pushed: [], pushing: true } }))).toContain("may have put");
  });

  it("offers no copy of a command that is cut, and explains every sign for a hidden value", () => {
    show({ try_commands: [{ setup: ["echo start of it …(cut)"], start: "curl -H 'Authorization: Bearer [redacted]' x" }] });
    expect(screen.getByTestId("command-cut").textContent).toContain("cannot be copied");
    expect(screen.queryByRole("button", { name: "Copy setup command 1" })).toBeNull();
    expect(screen.getByRole("button", { name: "Copy the start command" })).toBeTruthy();
    expect(screen.getByTestId("try-commands").textContent).toContain("shows as [redacted]: put yours there");
  });

  it("says in the push dialog that the push also sends what the page cannot show", () => {
    show({ diff: { files: [{ path: "a.bin", status: "added", added: 0, removed: 0, binary: true }], added: 0, removed: 0, patch: "", truncated: false } });
    fireEvent.click(screen.getByRole("button", { name: "Push the branch to test it" }));
    expect(screen.getByTestId("push-dialog").textContent).toContain("1 changed file is not in the patch in full");
    expect(screen.getByTestId("push-dialog").textContent).toContain("The push sends all of it.");
  });

  it("does not say that nothing is pushed after a push that ended without a clear answer", () => {
    expect(leftOnRemote(ticketRun(), pack({ branch_push: { pushed: [], error: "git push timed out after 60000 ms" } }))).toContain("may have put");
  });
});
