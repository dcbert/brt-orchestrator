// @vitest-environment jsdom
import type { Run } from "@brt/protocol";
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { TooltipProvider } from "../../components/ui/tooltip.tsx";
import { run } from "../../testing/fixtures.ts";
import { ChangeRequestStatus, mergeReadOf, PrStatus } from "./PrState.tsx";

afterEach(cleanup);

describe("PrStatus", () => {
  const missing = run({ state: "delivered", branch: "feature/x", pr_url: "https://github.com/o/solar/pull/6", pr_not_found_since: "2026-12-10T10:00:00.000Z" });
  const now = Date.parse("2026-12-13T10:00:00.000Z");

  it("says since when no PR is found in the run view, and explains it on keyboard focus", async () => {
    render(
      <TooltipProvider>
        <PrStatus run={missing} now={now} />
      </TooltipProvider>,
    );
    expect(screen.getByTestId("pr-status").textContent).toBe("No PR foundfirst missed 3 days ago");
    act(() => screen.getByText("No PR found").focus());
    expect((await screen.findByRole("tooltip")).textContent).toContain("The state is read less often, up to once per hour.");
  });

  it("leaves the age out on a card", () => {
    render(
      <TooltipProvider>
        <PrStatus run={missing} now={now} showChecked={false} />
      </TooltipProvider>,
    );
    expect(screen.getByTestId("pr-status").textContent).toBe("No PR found");
  });

  it("never takes the merge of an earlier change of a repo for the state of a newer change request", () => {
    const url = "https://github.com/o/api/pull/8";
    const text = (merge: object) => {
      cleanup();
      const cr = { repo: "api", project: "o/api", url, merge: { repo: "api", state: "merged" as const, delivered_commit: "c".repeat(40), method: "merge" as const, ...merge } };
      render(<ChangeRequestStatus run={run({ state: "delivered", workspace: "work", change_requests: [cr] })} cr={cr} now={now} />);
      return document.body.textContent;
    };
    expect(text({})).toContain("Merged");
    expect(text({ earlier: true, pr_url: "https://github.com/o/api/pull/7" })).not.toContain("Merged");
    expect(text({ earlier: true, pr_url: url })).toContain("Merged");
  });

  it("knows the merge of an automatic delivery before the first read, and of no other run; the forge wins later", () => {
    const pr = { state: "delivered", pr_url: "https://github.com/o/solar/pull/6" } as const;
    const text = (over: Partial<Run>) => {
      cleanup();
      render(<PrStatus run={run({ ...pr, ...over })} now={now} />);
      return screen.getByTestId("pr-status").textContent;
    };
    expect(text({ delivered_by: "auto" })).toBe("Merged");
    expect(text({})).toBe("state not read yet");
    const merge = { state: "merged", delivered_commit: "c".repeat(40), method: "merge", since: "2026-12-13T12:00:00.000Z" } as const;
    expect(text({ state: "discarded", merge })).toBe("Merged");
    expect(text({ state: "discarded", merge: { ...merge, code: "merged_other_base" } })).toBe("state not read yet");
    expect(text({ delivered_by: "auto", pr_state: "closed" })).toBe("Closed");
  });

  it("says that the checks are not known, why, and what helps", () => {
    const unread = run({ state: "delivered", pr_url: "https://github.com/o/solar/pull/6", pr_state: "open", pr_checks_unknown: "no_access" });
    const { rerender } = render(<PrStatus run={unread} now={now} />);
    expect(screen.getByTestId("pr-status").textContent).toContain("Openchecks not known");
    expect(screen.getByTestId("checks-unknown").textContent).toContain("classic token with the scope repo. BRT does not merge it automatically.");
    expect(screen.getByTestId("pr-status").textContent).not.toMatch(/passing|failing/);
    rerender(<PrStatus run={{ ...unread, pr_state: "merged", pr_checks_unknown: "not_read" }} now={now} />);
    expect(screen.getByTestId("checks-unknown").textContent).toBe("The forge did not answer that question.");
    rerender(<TooltipProvider><PrStatus run={unread} now={now} showChecked={false} /></TooltipProvider>);
    expect(screen.queryByTestId("checks-unknown")).toBeNull();
    expect(screen.getByTestId("pr-status").textContent).toBe("Openchecks not known");
  });

  const FACTS = { failing_checks: ["unit <b>tests</b>", "lint"], mergeable: "conflict", changes_requested: 2, comments: 3 } as const;
  const marked = run({
    state: "delivered",
    pr_url: "https://github.com/o/solar/pull/6",
    pr_state: "open",
    pr_checks: "failing",
    pr_checked_at: "2026-12-13T09:57:00.000Z",
    pr_facts: { ...FACTS, failing_checks: [...FACTS.failing_checks] },
    pr_look: ["checks", "conflict", "changes_requested"],
  });

  it("says that the pull request needs a look and why, with the names of the checks as text", () => {
    const { container } = render(<PrStatus run={marked} now={now} />);
    expect(screen.getByTestId("pr-look").textContent).toBe("The pull request needs a lookchecks fail, it conflicts with its base branch, 2 reviews ask for changes3 commentsA follow-up run cannot merge the default branch into this branch. Solve the conflict on the forgeFailing: unit <b>tests</b>, lint");
    expect(container.querySelector("b")).toBeNull();
    expect(screen.getByTestId("pr-status").textContent).toContain("checked 3 min ago");
  });

  it("gives the reasons and the time of the read on a card, and says merge request on GitLab", () => {
    render(<PrStatus run={{ ...marked, forge: "gitlab" }} now={now} showChecked={false} />);
    const text = screen.getByTestId("pr-look").textContent;
    expect(text).toContain("The merge request needs a look");
    expect(text).toContain("checked 3 min ago");
    expect(text).not.toContain("unit");
  });

  it("says what the forge did not say, and nothing at all for an older runner", () => {
    const quiet: Run = { ...marked, pr_checks: "passing", pr_facts: { mergeable: "unknown", comments: 1 } };
    delete quiet.pr_look;
    const { rerender } = render(<PrStatus run={quiet} now={now} />);
    expect(screen.getByTestId("pr-look").textContent).toBe("1 comment, conflicts and reviews not known");
    rerender(<PrStatus run={quiet} now={now} showChecked={false} />);
    expect(screen.queryByTestId("pr-look")).toBeNull();
    const older = { ...quiet };
    delete older.pr_facts;
    rerender(<PrStatus run={older} now={now} />);
    expect(screen.queryByTestId("pr-look")).toBeNull();
  });

  it("does not call a conflict sure while the forge looks again", () => {
    render(<PrStatus run={{ ...marked, pr_checks: "passing", pr_look: ["conflict"], pr_facts: { mergeable: "unknown", changes_requested: 0 } }} now={now} />);
    expect(screen.getByTestId("pr-look").textContent).toContain("it had a conflict with its base branch when the forge last said so");
    cleanup();
    render(<PrStatus run={{ ...marked, pr_checks: "passing", pr_look: ["changes_requested"], pr_facts: { mergeable: "yes" } }} now={now} />);
    expect(screen.getByTestId("pr-look").textContent).toContain("a review asked for changes when the forge last said so");
  });

  it("shows no mark once no pull request is found or it is merged, and marks each change request of a workspace run", () => {
    const { rerender } = render(
      <TooltipProvider>
        <PrStatus run={{ ...marked, pr_not_found_since: "2026-12-13T09:00:00.000Z" }} now={now} />
        <PrStatus run={{ ...marked, pr_state: "merged" }} now={now} />
      </TooltipProvider>,
    );
    expect(screen.queryByTestId("pr-look")).toBeNull();
    const cr = { repo: "api", project: "o/api", url: "https://github.com/o/api/pull/8", state: "open" as const, checks: "failing" as const, look: ["checks" as const] };
    rerender(<ChangeRequestStatus run={run({ state: "delivered", workspace: "work", change_requests: [cr] })} cr={cr} now={now} />);
    expect(screen.getByTestId("cr-look-api").textContent).toBe("The pull request needs a lookchecks fail");
  });
});

describe("what the merge step read", () => {
  const now = Date.parse("2026-12-13T10:00:00.000Z");
  const read = { state: "open" as const, checks: "failing" as const, checked_at: "2026-12-13T09:59:00.000Z" };
  const merge = { state: "waiting" as const, delivered_commit: "c".repeat(40), method: "merge" as const, since: "2026-12-13T09:00:00.000Z", forge_read: read };
  const waiting = run({ state: "merging", pr_url: "https://github.com/o/solar/pull/6", merge });
  const text = (over: Partial<Run> = {}) => {
    cleanup();
    render(<PrStatus run={{ ...waiting, ...over }} now={now} />);
    return screen.getByTestId("pr-status").textContent;
  };

  it("shows a red check while the run waits and after it stopped there", () => {
    expect(text()).toBe("Openchecks failingchecked 1 min ago");
    expect(text({ state: "needs_attention", merge: { ...merge, state: "stopped" } })).toBe("Openchecks failingchecked 1 min ago");
  });

  it("gives way to a newer read of the poll, and not to an older one", () => {
    expect(text({ state: "needs_attention", pr_state: "merged", pr_checks: "passing", pr_checked_at: "2026-12-13T09:59:30.000Z" })).toContain("Mergedchecks passing");
    expect(text({ state: "needs_attention", pr_state: "open", pr_checks: "passing", pr_checked_at: "2026-12-13T09:00:00.000Z" })).toContain("checks failing");
  });

  it("is not used once the run is past the merge", () => {
    expect(text({ state: "delivered" })).toBe("state not read yet");
  });

  it("never calls checks that were not read passed or failed", () => {
    const unread = { state: read.state, checked_at: read.checked_at };
    expect(text({ merge: { ...merge, forge_read: unread } })).toContain("checks not known");
    expect(screen.getByTestId("checks-unknown").textContent).toBe("The merge step stopped before it read them. Look at the checks on the forge.");
  });

  it("says why the checks of another head are not known", () => {
    text({ merge: { ...merge, forge_read: { state: "open", head_moved: true, checked_at: read.checked_at } } });
    expect(screen.getByTestId("pr-status").textContent).toContain("checks not known");
    expect(screen.getByTestId("checks-unknown").textContent).toBe("The change request has another commit than the delivered one, and BRT did not read its checks. Look at them on the forge.");
  });

  it("counts a read only while a page shows it", () => {
    const repo = { repo: "api", state: "waiting" as const, delivered_commit: "c".repeat(40), method: "merge" as const, forge_read: read };
    expect(mergeReadOf(waiting, merge)).toEqual(read);
    expect(mergeReadOf(run({ state: "needs_attention" }), repo)).toEqual(read);
    expect(mergeReadOf(run({ state: "delivered" }), merge)).toBeUndefined();
    expect(mergeReadOf(waiting, { ...repo, earlier: true })).toBeUndefined();
  });

  it("shows each change request of a workspace run", () => {
    const repo = { repo: "api", state: "waiting" as const, delivered_commit: "c".repeat(40), method: "merge" as const, forge_read: read };
    const cr = { repo: "api", project: "o/api", url: "https://github.com/o/api/pull/8", merge: repo };
    const shown = (entry: typeof cr | { repo: string; project: string; url: string; merge: typeof repo & { earlier: true } }) => {
      cleanup();
      render(<ChangeRequestStatus run={run({ state: "merging", workspace: "work", change_requests: [entry] })} cr={entry} now={now} />);
      return screen.getByTestId("cr-status-api").textContent;
    };
    expect(shown(cr)).toBe("Openchecks failingchecked 1 min ago");
    expect(shown({ ...cr, merge: { ...repo, earlier: true } })).toBe("state not read yet");
  });
});
