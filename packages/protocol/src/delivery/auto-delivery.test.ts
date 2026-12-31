import { describe, expect, it } from "vitest";
import { Settings, SettingsUpdate, applySettingsUpdate } from "../wire/api.ts";
import {
  AUTO_DELIVERY_DEFAULTS,
  AUTO_DELIVERY_LIMITS,
  AutoDeliveryActor,
  AutoDeliveryRepo,
  type AutoDeliverySettings,
  BUILTIN_PROTECTED_PATHS,
  ORCHESTRATOR_ACTOR,
  ProtectedPaths,
  ReleaseAutoDeliveryRequest,
  SetAutoDeliveryConditionRequest,
  SetAutoDeliveryEnabledRequest,
  SettingsLogEntry,
  protectedPathProblem,
} from "./auto-delivery.ts";

const AT = "2026-12-20T10:00:00.000Z";
const SOLAR = { enabled: true, max_changed_lines: 400, max_files: 15, protected_paths: [], merge_method: "merge", changed_at: AT, changed_by: { login: "0a1b2c3d", name: "Ada" } } as const;
const ON: AutoDeliverySettings = { repos: { solar: { ...SOLAR, protected_paths: [] } }, workspaces: {} };

describe("protectedPathProblem", () => {
  it("accepts repo-relative globs with *, ? and whole-segment **", () => {
    for (const glob of ["package.json", "src/**", "**/*.test.ts", "config/?.yml", "docs/**/index.md", ...BUILTIN_PROTECTED_PATHS]) expect(protectedPathProblem(glob)).toBeNull();
  });

  it("refuses a glob that is absolute, leaves the repo, has a NUL or matches nothing or everything by mistake", () => {
    const refused = [
      "",
      "/etc/passwd",
      "C:/x",
      "~/x",
      "src\\x",
      "../x",
      "src/../x",
      "./src/**",
      "src\0x",
      "src/\u0007",
      " src/**",
      "src/",
      "src//x",
      "src/**.ts",
      "a***",
      "src/[ab].ts",
      "src/{a,b}.ts",
      "!src/**",
      "**",
      "*",
      "**/*",
      "*/**",
      "x".repeat(AUTO_DELIVERY_LIMITS.protectedPath + 1),
    ];
    for (const glob of refused) expect(protectedPathProblem(glob), JSON.stringify(glob)).not.toBeNull();
    expect(protectedPathProblem("**/*")).toMatch(/every file/);
  });

  it("refuses a list that is too long, repeats a glob or repeats a built-in one", () => {
    expect(ProtectedPaths.safeParse(Array.from({ length: AUTO_DELIVERY_LIMITS.protectedPaths }, (_, i) => `f${i}`)).success).toBe(true);
    expect(ProtectedPaths.safeParse(Array.from({ length: AUTO_DELIVERY_LIMITS.protectedPaths + 1 }, (_, i) => `f${i}`)).success).toBe(false);
    expect(ProtectedPaths.safeParse(["a", "a"]).success).toBe(false);
    expect(ProtectedPaths.safeParse([".github/**"]).success).toBe(false);
  });
});

describe("requests", () => {
  it("change exactly one condition, within the bounds", () => {
    expect(SetAutoDeliveryConditionRequest.safeParse({ max_files: 3, if_changed_at: null }).success).toBe(true);
    expect(SetAutoDeliveryConditionRequest.safeParse({ max_files: 3, max_changed_lines: 10, if_changed_at: null }).success).toBe(false);
    expect(SetAutoDeliveryConditionRequest.safeParse({ if_changed_at: null }).success).toBe(false);
    expect(SetAutoDeliveryConditionRequest.safeParse({ max_files: 3 }).success).toBe(false);
    expect(SetAutoDeliveryConditionRequest.safeParse({ max_changed_lines: AUTO_DELIVERY_LIMITS.maxChangedLines + 1, if_changed_at: null }).success).toBe(false);
    expect(SetAutoDeliveryConditionRequest.safeParse({ max_changed_lines: 0, if_changed_at: null }).success).toBe(false);
    expect(SetAutoDeliveryConditionRequest.safeParse({ max_files: 1.5, if_changed_at: null }).success).toBe(false);
    expect(SetAutoDeliveryConditionRequest.safeParse({ merge_method: "fast-forward", if_changed_at: null }).success).toBe(false);
    expect(SetAutoDeliveryConditionRequest.safeParse({ max_files: 3, enabled: true, if_changed_at: null }).success).toBe(false);
  });

  it("take a short name without control characters and nothing unknown", () => {
    expect(SetAutoDeliveryEnabledRequest.safeParse({ enabled: true, name: "  Ada  " }).data?.name).toBe("Ada");
    expect(SetAutoDeliveryEnabledRequest.safeParse({ enabled: true, name: "x".repeat(61) }).success).toBe(false);
    expect(SetAutoDeliveryEnabledRequest.safeParse({ enabled: true, name: "a\u202eb" }).success).toBe(false);
    expect(SetAutoDeliveryEnabledRequest.safeParse({ enabled: true, name: "   " }).success).toBe(false);
    expect(SetAutoDeliveryEnabledRequest.safeParse({ enabled: true, max_files: 3 }).success).toBe(false);
    expect(ReleaseAutoDeliveryRequest.safeParse({ confirm: "start", name: "Ada", if_stopped_at: AT }).success).toBe(true);
    expect(ReleaseAutoDeliveryRequest.safeParse({ confirm: "yes", name: "Ada", if_stopped_at: AT }).success).toBe(false);
  });
});

describe("Settings.auto_delivery", () => {
  it("is absent in an older settings document, which still loads", () => {
    const old = Settings.parse({ repo_limits: { solar: 1 }, templates: [], memory: { repos: { solar: { enabled: true } } }, version: 3 });
    expect(old.auto_delivery).toBeUndefined();
  });

  it("is never changed by a settings save, whatever the body holds", () => {
    const crafted = structuredClone(ON);
    crafted.repos.other = { ...SOLAR, protected_paths: [] };
    const stored = Settings.parse({ version: 2 });
    const update = SettingsUpdate.parse({ templates: [], repo_limits: {}, auto_delivery: crafted });
    expect(applySettingsUpdate(stored, update).auto_delivery).toBeUndefined();
    const storedOn = Settings.parse({ version: 2, auto_delivery: ON });
    expect(applySettingsUpdate(storedOn, SettingsUpdate.parse({ templates: [], repo_limits: {} })).auto_delivery).toEqual(ON);
    expect(applySettingsUpdate(storedOn, SettingsUpdate.parse({ templates: [], repo_limits: {}, auto_delivery: "junk" })).auto_delivery).toEqual(ON);
  });
});

describe("merge method default", () => {
  it("is a merge commit; squash and rebase stay possible per repo", () => {
    expect(AUTO_DELIVERY_DEFAULTS.merge_method).toBe("merge");
    for (const method of ["merge", "squash", "rebase"]) expect(AutoDeliveryRepo.safeParse({ ...SOLAR, merge_method: method }).success).toBe(true);
  });

  it("an entry the server moved carries the old value; an entry without it still reads", () => {
    const moved = { ...SOLAR, merge_method_changed_by_server: { at: AT, from: "squash", reason: "the default changed" } };
    expect(AutoDeliveryRepo.parse(moved).merge_method_changed_by_server?.from).toBe("squash");
    expect(AutoDeliveryRepo.parse(SOLAR).merge_method_changed_by_server).toBeUndefined();
  });

  it("names the server as the orchestrator in the log, with a reason; a person's line has none", () => {
    expect(AutoDeliveryActor.safeParse(ORCHESTRATOR_ACTOR).success).toBe(true);
    const line = { seq: 1, at: AT, actor: ORCHESTRATOR_ACTOR, scope: "repo", name: "solar", field: "merge_method", old_value: "squash", new_value: "merge", reason: "the default changed" };
    expect(SettingsLogEntry.parse(line).reason).toBe("the default changed");
    const { reason, ...person } = { ...line, actor: { login: "0a1b2c3d", name: "Ada" } };
    void reason;
    expect(SettingsLogEntry.parse(person).reason).toBeUndefined();
  });
});
