import { describe, expect, it } from "vitest";
import type { Run } from "@brt/protocol";
import { SERVER_PATCH_LIMIT } from "../orchestrator/orchestrator.ts";
import { BINARY_UNCHECKED, TRUNCATED_NOTE } from "../runs/evidence.ts";
import { Harness, PATCH, nextRound, toDecision } from "../testing/test-support-delivery.ts";
import { ON, allOn, shop, wsDecision } from "../testing/test-support-workspace.ts";

// Built from parts, so this file holds no text with the shape of a credential.
const TOKEN = `ghp_${"A1b2C3d4E5f6G7h8J9k0L1m2N3p4Q5r6S7t8"}`;
const WITH_TOKEN = PATCH.replace("+x\n", `+const token = "${TOKEN}";\n`);

function harness(): Harness {
  const h = new Harness(":memory:", ON);
  h.base = "b".repeat(40);
  h.tree = (round) => String(round).repeat(40);
  return h;
}

const run = (h: Harness, id: string): Run => h.store.getRun(id) as Run;
const stoppedBy = (h: Harness, id: string) => h.decisions(id).at(-1)?.checks.filter((c) => !c.ok).flatMap((c) => c.reasons.map((r) => [c.id, r.kind, r.repo]));

describe("a credential in a changed line", () => {
  it("stops the automatic delivery, and the run and the evidence name the place and never the text", () => {
    const h = harness();
    h.switchOn();
    h.patch = WITH_TOKEN;
    const id = toDecision(h);
    expect(h.decisions(id).at(-1)).toMatchObject({ mode: "person", shadow: false });
    expect(stoppedBy(h, id)).toEqual([["no_open_warnings", "credential_in_change", undefined]]);
    expect(run(h, id)).toMatchObject({ state: "to_evaluate", credential_found: true });
    expect(h.commandTypes()).not.toContain("run.deliver");
    const pack = h.orchestrator.evidence(id);
    expect(pack.credentials).toEqual({ found: [{ path: "src/cli.ts", line: 1, kind: "GitHub token" }] });
    expect(JSON.stringify([pack.credentials, pack.delivery_decision, run(h, id)])).not.toContain(TOKEN);
    // The patch is the evidence, and it stays as the runner sent it.
    expect(pack.diff?.patch).toBe(WITH_TOKEN);
  });

  it("can still be approved by a person", () => {
    const h = harness();
    h.patch = WITH_TOKEN;
    const id = toDecision(h);
    h.orchestrator.evaluate(id, { decision: "approve", tree: h.tree(1), override: false });
    expect(run(h, id).state).toBe("delivering");
  });

  it("is still named after a later round took it out of the change, and after a restart", () => {
    const h = harness();
    h.patch = WITH_TOKEN;
    const id = toDecision(h);
    h.orchestrator.evaluate(id, { decision: "request_changes", text: "Take the token out.", override: false });
    h.patch = PATCH;
    nextRound(h, id, 2);
    expect(h.orchestrator.evidence(id).credentials).toEqual({ found: [{ path: "src/cli.ts", line: 1, kind: "GitHub token", earlier_round: 1 }] });
    expect(run(h, id).credential_found).toBe(true);
    expect(stoppedBy(h, id)).toContainEqual(["no_open_warnings", "credential_in_change", undefined]);
  });

  it("says that it could not check a cut patch and a binary file, and never that it found nothing", () => {
    const h = harness();
    // A cut round does not pass: after the review a person decides about the size, with no decision about a delivery.
    const emit = h.emit.bind(h);
    let id = "";
    h.emit = (runId, event, session = null) => ((id = runId), emit(runId, event.type === "diff.captured" ? { ...event, truncated: true } : event, session));
    toDecision(h);
    expect(run(h, id).state).toBe("needs_attention");
    expect(h.decisions(id)).toEqual([]);
    const pack = h.orchestrator.evidence(id);
    expect(pack).not.toHaveProperty("credentials");
    expect(pack.report_problems).toContain(TRUNCATED_NOTE);
    const binary = harness();
    binary.files = [{ path: "src/cli.ts", status: "modified", added: 12, removed: 3, binary: true }];
    expect(binary.orchestrator.evidence(toDecision(binary)).report_problems.join(" ")).toContain(BINARY_UNCHECKED);
  });

  it("takes a patch over its own limit as cut", () => {
    const h = harness();
    h.patch = `${PATCH}${"+x\n".repeat(SERVER_PATCH_LIMIT / 3)}+const token = "${TOKEN}";\n`;
    let id = "";
    const emit = h.emit.bind(h);
    h.emit = (runId, event, session = null) => ((id = runId), emit(runId, event, session));
    toDecision(h);
    expect(run(h, id).state).toBe("needs_attention");
    expect(h.decisions(id)).toEqual([]);
    const stored = h.events(id).findLast((event) => event.type === "diff.captured");
    expect(stored).toMatchObject({ truncated: true });
    expect(stored?.type === "diff.captured" && stored.patch.length).toBe(SERVER_PATCH_LIMIT);
    expect(h.orchestrator.evidence(id).report_problems).toContain(TRUNCATED_NOTE);
  });

  it("names the repo of a workspace run", () => {
    const h = shop();
    allOn(h);
    const id = wsDecision(h, { patches: { web: WITH_TOKEN } });
    expect(h.orchestrator.evidence(id).credentials).toEqual({ found: [{ repo: "web", path: "src/cli.ts", line: 1, kind: "GitHub token" }] });
    expect(stoppedBy(h, id)).toEqual([["no_open_warnings", "credential_in_change", "web"]]);
    expect(run(h, id)).toMatchObject({ state: "to_evaluate", credential_found: true });
  });
});
