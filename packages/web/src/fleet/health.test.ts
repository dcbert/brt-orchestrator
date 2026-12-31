import type { Machine } from "@brt/protocol";
import { describe, expect, it } from "vitest";
import { machine } from "../testing/fixtures.ts";
import { machineHealth } from "./health.ts";

const confined = { gates: true, sessions: true, dedicated_user: true };
const open = { gates: false, sessions: false, dedicated_user: false };
const at = "2026-12-19T10:00:00Z";
const gatesCheck = (repo: string, status: "ok" | "warn" | "failed") => ({ id: "gates", repo, status, message: status });
const markers = (m: Machine, onlyHere = 0) => machineHealth(m, m.repos, onlyHere).markers.map((x) => [x.kind, x.tone, x.short]);

describe("machineHealth", () => {
  it("finds nothing on a confined machine with repos, gates and a clean preflight", () => {
    const m = machine({ sandbox: confined, repos: ["solar"], preflight: { finished_at: at, duration_ms: 1, checks: [gatesCheck("solar", "ok")] } });
    expect(machineHealth(m, m.repos, 0)).toEqual({ live: true, markers: [], needsLook: false });
  });

  it("names every safety problem of an online machine, danger first, before the notes", () => {
    const m = machine({
      sandbox: open,
      repos: ["solar", "web", "api"],
      preflight: {
        finished_at: at,
        duration_ms: 1,
        checks: [gatesCheck("web", "warn"), gatesCheck("api", "failed"), { id: "tracker", status: "failed", message: "gh" }, { id: "origin_head", repo: "solar", status: "warn", message: "dev" }],
      },
    });
    expect(markers(m)).toEqual([
      ["safety", "danger", "Gates refused: api"],
      ["safety", "danger", "Preflight: 1 failed"],
      ["safety", "attention", "Not confined"],
      ["safety", "attention", "No gates: web"],
      ["note", "attention", "Preflight: 1 warning"],
    ]);
    expect(machineHealth(m, m.repos, 0).needsLook).toBe(true);
  });

  it("judges a disabled and offline machine on its last report: neutral, not counted", () => {
    const m = machine({ online: false, enabled: false, last_seen: at, sandbox: open });
    expect(machineHealth(m, m.repos, 1)).toEqual({
      live: false,
      needsLook: false,
      markers: [
        { id: "not_confined", kind: "safety", tone: "neutral", short: "Not confined" },
        { id: "blocked_queue", kind: "note", tone: "neutral", short: "1 queued run can only run on this machine" },
      ],
    });
  });

  it("names a machine the server holds back, also while it is kept away, and not once that is over", () => {
    const slowed = { state: "slowed" as const, since: at, reason: "too fast" };
    const m = machine({ sandbox: confined, repos: ["solar"], traffic: slowed });
    expect(markers(m)).toContainEqual(["safety", "attention", "Slowed: too many events"]);
    expect(machineHealth(m, m.repos, 0).needsLook).toBe(true);
    const away = machine({ online: false, last_seen: at, sandbox: open, traffic: { ...slowed, state: "disconnected" } });
    expect(markers(away)).toEqual([
      ["safety", "attention", "Disconnected: too many events"],
      ["safety", "neutral", "Not confined"],
    ]);
    expect(machineHealth(away, away.repos, 0).needsLook).toBe(true);
    expect(markers(machine({ sandbox: confined, repos: ["solar"], traffic: { ...slowed, ended_at: at } })).flat()).not.toContain("Slowed: too many events");
  });

  it("does not count an enabled machine that went offline either", () => {
    const m = machine({ online: false, last_seen: at, sandbox: open });
    const health = machineHealth(m, m.repos, 0);
    expect(health.live).toBe(false);
    expect(health.needsLook).toBe(false);
    expect(health.markers.map((x) => x.tone)).toEqual(["neutral"]);
  });

  it("treats an online runner that reports no sandbox as not confined: amber, counted", () => {
    const m = machine({ sandbox: undefined, repos: ["solar"] });
    expect(markers(m)).toEqual([["safety", "attention", "Sandbox not reported"]]);
    expect(machineHealth(m, m.repos, 0).needsLook).toBe(true);
  });

  it("shows the same words calmly when that runner is offline", () => {
    const m = machine({ online: false, last_seen: at, sandbox: undefined, repos: ["solar"] });
    expect(markers(m)).toEqual([["safety", "neutral", "Sandbox not reported"]]);
    expect(machineHealth(m, m.repos, 0).needsLook).toBe(false);
  });

  it("notes queued runs only a draining or offline machine can take, and not on a machine that takes work", () => {
    expect(markers(machine({ sandbox: confined, draining: true }), 2)).toEqual([["note", "attention", "2 queued runs can only run on this machine"]]);
    expect(markers(machine({ sandbox: confined }), 2)).toEqual([]);
  });

  it("flags an online machine with no repo, and nothing on a machine that never connected", () => {
    expect(markers(machine({ repos: [], sandbox: confined }))).toEqual([["note", "attention", "No repo: takes no run"]]);
    expect(machineHealth(machine({ online: false, last_seen: null, repos: [] }), [], 0)).toEqual({ live: false, markers: [], needsLook: false });
  });
});
