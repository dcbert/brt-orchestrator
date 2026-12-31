// @vitest-environment jsdom
import { DECISION_CHECKS, type DecisionCheck, type DeliveryDecision, type EvidencePack } from "@brt/protocol";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { run } from "../../testing/fixtures.ts";
import { WhyWaits } from "./WhyWaits.tsx";

afterEach(cleanup);

const text = (el: Element) => (el.textContent ?? "").replace(/[\u2068\u2069]/g, "");

const waiting = run({ kind: "ticket", state: "to_evaluate", stage: "evaluate" });
const passed = (id: DecisionCheck["id"]): DecisionCheck => ({ id, ok: true, reasons: [] });
const decision = (checks: DecisionCheck[], mode: DeliveryDecision["mode"] = "person"): DeliveryDecision => ({ mode, shadow: true, version: 2, checks });
const pack = (d: DeliveryDecision | undefined): EvidencePack => ({
  run_id: waiting.id,
  gates_configured: true,
  rounds: [],
  gates_passed: true,
  changed_during_gates: [],
  fix_rounds: 0,
  report_problems: [],
  report_problem_details: [],
  policy_denials: [],
  diff: { files: [{ path: "pyproject.toml", status: "modified", added: 600, removed: 12, binary: false }], added: 600, removed: 12, patch: "", truncated: false },
  ...(d ? { delivery_decision: d } : {}),
});

const fixture = decision(
  DECISION_CHECKS.map((id) =>
    id === "size"
      ? { id, ok: false, reasons: [{ code: "too_many_lines", value: 612, limit: 400 }] }
      : id === "protected_paths"
        ? { id, ok: false, reasons: [{ code: "protected_path", file: 0, glob: "pyproject.toml" }] }
        : id === "runner"
          ? { id, ok: false, reasons: [{ code: "runner_cannot_merge" }] }
          : passed(id),
  ),
);

describe("why this run waits", () => {
  it("lists the failed checks first, each with its value and limit, one step away", () => {
    render(<WhyWaits run={waiting} pack={pack(fixture)} />);
    expect(text(screen.getByTestId("why-waits-result"))).toBe("A person approves: 3 of 8 checks stop automatic delivery.");
    const toggle = screen.getByRole("button", { name: "Show the 8 checks" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(toggle);
    const rows = within(screen.getByRole("list", { name: "Checks of the delivery decision" })).getAllByTestId(/^check-/);
    expect(rows.map((r) => [r.dataset.testid, r.dataset.ok])).toEqual([
      ["check-runner", "false"],
      ["check-size", "false"],
      ["check-protected_paths", "false"],
      ["check-setting", "true"],
      ["check-run", "true"],
      ["check-gates_green", "true"],
      ["check-real_gates", "true"],
      ["check-no_open_warnings", "true"],
    ]);
    expect(text(screen.getByTestId("check-size"))).toContain("Size: 612 changed lines, limit 400.");
    expect(text(screen.getByTestId("check-size"))).toContain("the runner's report");
    expect(text(screen.getByTestId("check-protected_paths"))).toContain("pyproject.toml matches the protected path pyproject.toml.");
  });

  it("says a passed decision would qualify, and that it was not delivered", () => {
    render(<WhyWaits run={waiting} pack={pack(decision(DECISION_CHECKS.map(passed), "auto"))} />);
    expect(text(screen.getByTestId("why-waits-result"))).toBe("Would qualify for automatic delivery. Shadow mode: it was not delivered. It waits for you.");
  });

  it("reads the result only through isAutomaticDecision", () => {
    const checks = DECISION_CHECKS.map((id) => (id === "run" ? { id, ok: false, reasons: [{ code: "person_acted" }] } : passed(id)));
    render(<WhyWaits run={waiting} pack={pack(decision(checks, "auto"))} />);
    expect(text(screen.getByTestId("why-waits-result"))).toBe("A person approves: 1 of 8 checks stop automatic delivery.");
  });

  it("shows a reason code from a newer server as such", () => {
    const checks = DECISION_CHECKS.map((id) => (id === "real_gates" ? { id, ok: false, reasons: [{ code: "from_a_newer_server" }] } : passed(id)));
    render(<WhyWaits run={waiting} pack={pack(decision(checks))} />);
    fireEvent.click(screen.getByRole("button", { name: "Show the 8 checks" }));
    expect(text(screen.getByTestId("check-real_gates"))).toContain("Other reason (from_a_newer_server).");
  });

  it("says when the decision code failed", () => {
    render(<WhyWaits run={waiting} pack={pack({ ...decision([]), error: "TypeError" })} />);
    expect(text(screen.getByTestId("why-waits-result"))).toBe("A person approves: the decision could not be computed (TypeError).");
    expect(screen.queryByRole("button", { name: /Show the/ })).toBeNull();
  });

  it("is absent without a decision, and for a run that does not wait", () => {
    render(<WhyWaits run={waiting} pack={pack(undefined)} />);
    expect(screen.queryByTestId("why-waits")).toBeNull();
    cleanup();
    render(<WhyWaits run={{ ...waiting, state: "delivered" }} pack={pack(fixture)} />);
    expect(screen.queryByTestId("why-waits")).toBeNull();
  });
});
