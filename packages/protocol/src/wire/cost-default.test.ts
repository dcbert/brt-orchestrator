import { describe, expect, it } from "vitest";
import { applySettingsUpdate, CreateRunRequest, DEFAULT_COST_LIMIT_USD, newRunCostLimit, Settings, SettingsUpdate, takesDefaultCostLimit } from "./api.ts";

const stored = Settings.parse({ new_run_cost_limit_usd: null });
const save = (update: object) => applySettingsUpdate(stored, SettingsUpdate.parse(update));

describe("the default cost limit of a new run", () => {
  it("is the built-in value until a person sets one, and null switches it off", () => {
    expect(newRunCostLimit(Settings.parse({}))).toBe(DEFAULT_COST_LIMIT_USD);
    expect(newRunCostLimit(stored)).toBeNull();
    expect(newRunCostLimit(save({ new_run_cost_limit_usd: 3 }))).toBe(3);
  });

  it("stays when a save does not name it", () => {
    expect(save({}).new_run_cost_limit_usd).toBeNull();
  });

  it("refuses a save above the highest limit", () => {
    expect(SettingsUpdate.safeParse({ new_run_cost_limit_usd: 10_001 }).success).toBe(false);
    expect(SettingsUpdate.safeParse({ new_run_cost_limit_usd: 0 }).success).toBe(false);
  });

  it("is only for the runs that can raise their limit", () => {
    expect(takesDefaultCostLimit({ kind: "ticket" })).toBe(true);
    expect(takesDefaultCostLimit({ kind: "ticket", workspace: "work" })).toBe(false);
    expect(takesDefaultCostLimit({ kind: "prompt" })).toBe(false);
  });

  it("keeps what a template says when an older page saves it without the field", () => {
    const template = { id: "t1", name: "n", kind: "ticket", repo: "a" };
    const kept = applySettingsUpdate(Settings.parse({ templates: [{ ...template, cost_limit: "none" }] }), SettingsUpdate.parse({ templates: [template] }));
    expect(kept.templates[0]?.cost_limit).toBe("none");
  });

  it("drops what a template said once it has a limit of its own, or with null", () => {
    const template = { id: "t1", name: "n", kind: "ticket", repo: "a" };
    const stored = Settings.parse({ templates: [{ ...template, cost_limit: "default" }] });
    const save = (update: object) => applySettingsUpdate(stored, SettingsUpdate.parse({ templates: [{ ...template, ...update }] })).templates[0];
    expect(save({ limits: { max_cost_usd: 3 } })?.cost_limit).toBeUndefined();
    expect(save({ cost_limit: null })?.cost_limit).toBeUndefined();
  });

  it("is never added to a request", () => {
    expect(CreateRunRequest.parse({ kind: "ticket", repo: "a", ticket_number: 1 }).limits).toEqual({});
  });
});
