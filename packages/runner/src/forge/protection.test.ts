import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FORGE_PROTECTION, PROTECTION_SERVER_WAIT_MS, ProtectionAnswer, type RunnerFrame, type ServerFrame } from "@brt/protocol";
import { createFakeDriver } from "@brt/testkit";
import { GITLAB_PIPELINE_CHECK, GITLAB_READER_VERIFIED, MAX_ANSWER_BYTES, PROTECTION_DEADLINE_MS, withDeadline, ghApiGet, glabApiGet, readGithubProtection, readGitlabProtection, readOnlyApiArgs, type ApiAnswer, type ApiGet } from "./protection.ts";
import { createRunner, type Runner } from "../runs/runner.ts";
import { FakeHub, TOKEN, makeRepo, type GitFixture } from "../testing/test-support.ts";
import { removeTree } from "../workspace/workspace.ts";

const FIXTURES = new URL("../../fixtures/forge-protection/", import.meta.url);
const fixture = (name: string): string => readFileSync(new URL(name, FIXTURES), "utf8");
const ok = (name: string): ApiAnswer => ({ status: 200, body: fixture(name) });
const json = (value: unknown): ApiAnswer => ({ status: 200, body: JSON.stringify(value) });
const refused = (status: number, message: string): ApiAnswer => ({ status, body: JSON.stringify({ message, status: String(status) }), error: `gh: ${message} (HTTP ${status})` });

// A forge that answers from a table; any other endpoint is a 404. Every endpoint asked is kept.
function forge(table: Record<string, ApiAnswer>): ApiGet & { asked: string[] } {
  const asked: string[] = [];
  const get = async (endpoint: string): Promise<ApiAnswer> => {
    readOnlyApiArgs(endpoint);
    asked.push(endpoint);
    return table[endpoint] ?? refused(404, "Not Found");
  };
  return Object.assign(get, { asked });
}

const PRIVATE = "owner/private-repo";
const PUBLIC = "owner/public-repo";
const pub = (over: Record<string, ApiAnswer> = {}) =>
  forge({
    "repos/owner/public-repo": ok("github-public-repo.json"),
    "repos/owner/public-repo/branches/main": ok("github-public-branch.json"),
    "repos/owner/public-repo/rules/branches/main?per_page=100": ok("github-public-rules.json"),
    "repos/owner/public-repo/rulesets/26956056": ok("github-public-ruleset.json"),
    ...over,
  });
const repoWith = (over: Record<string, unknown>) => json({ ...(JSON.parse(fixture("github-public-repo.json")) as object), ...over });
const branchWith = (required: Record<string, unknown>) => json({ ...(JSON.parse(fixture("github-public-branch.json")) as object), protected: true, protection: { enabled: true, required_status_checks: required } });

describe("GitHub, from recorded answers", () => {
  it("the private repo on a free plan: the branch rules answer 403, so it is not known, never protected or not protected", async () => {
    const get = forge({
      "repos/owner/private-repo": ok("github-private-repo.json"),
      "repos/owner/private-repo/branches/main": ok("github-private-branch.json"),
      "repos/owner/private-repo/rules/branches/main?per_page=100": { status: 403, body: fixture("github-private-rules.403.json"), error: fixture("github-private-rules.403.stderr").trim() },
    });
    expect(await readGithubProtection(get, PRIVATE)).toEqual({
      state: "unknown",
      reason: "rules_unreadable",
      detail: "Upgrade to GitHub Pro or make this repository public to enable this feature. (HTTP 403)",
      branch: "main",
    });
    expect(get.asked).toEqual(["repos/owner/private-repo", "repos/owner/private-repo/branches/main", "repos/owner/private-repo/rules/branches/main?per_page=100"]);
  });

  it("the public repo: protected by a ruleset without a required check is not protected with a check", async () => {
    const get = pub();
    expect(await readGithubProtection(get, PUBLIC)).toEqual({ state: "unprotected", reason: "no_required_check", branch: "main" });
    // No ruleset holds a required check, so no ruleset is read.
    expect(get.asked).not.toContain("repos/owner/public-repo/rulesets/26956056");
  });
});

describe("GitHub, from answers made by hand in the documented shape", () => {
  it("classic protection with checks enforced for everyone is protected, with the names of the checks", async () => {
    expect(await readGithubProtection(pub({ "repos/owner/public-repo/branches/main": ok("github-classic-required.handmade.json") }), PUBLIC)).toEqual({
      state: "protected",
      required_checks: ["ci", "lint"],
      branch: "main",
    });
  });

  it("checks that do not bind administrators bind this login only when the forge says it is no administrator", async () => {
    const branch = branchWith({ enforcement_level: "non_admins", contexts: ["ci"], checks: [] });
    expect(await readGithubProtection(pub({ "repos/owner/public-repo/branches/main": branch }), PUBLIC)).toMatchObject({ state: "unprotected", reason: "login_can_skip" });
    const notAdmin = repoWith({ permissions: { admin: false, push: true, pull: true } });
    expect(await readGithubProtection(pub({ "repos/owner/public-repo": notAdmin, "repos/owner/public-repo/branches/main": branch }), PUBLIC)).toMatchObject({ state: "protected", required_checks: ["ci"] });
    const noPermissions = repoWith({ permissions: undefined });
    expect(await readGithubProtection(pub({ "repos/owner/public-repo": noPermissions, "repos/owner/public-repo/branches/main": branch }), PUBLIC)).toMatchObject({ state: "unknown", reason: "skip_unknown" });
  });

  it("checks that are listed but not enforced are not protection", async () => {
    const branch = branchWith({ enforcement_level: "off", contexts: ["ci"], checks: [] });
    expect(await readGithubProtection(pub({ "repos/owner/public-repo/branches/main": branch }), PUBLIC)).toMatchObject({ state: "unprotected", reason: "checks_not_enforced" });
  });

  it("a ruleset's required check is protection only when this login can never skip the ruleset", async () => {
    const rules = { "repos/owner/public-repo/rules/branches/main?per_page=100": ok("github-rules-required.handmade.json") };
    const never = pub({ ...rules, "repos/owner/public-repo/rulesets/42": ok("github-ruleset-never.handmade.json") });
    expect(await readGithubProtection(never, PUBLIC)).toEqual({ state: "protected", required_checks: ["test"], branch: "main" });
    expect(never.asked).toContain("repos/owner/public-repo/rulesets/42");
    const always = pub({ ...rules, "repos/owner/public-repo/rulesets/42": ok("github-public-ruleset.json") });
    expect(await readGithubProtection(always, PUBLIC)).toMatchObject({ state: "unprotected", reason: "login_can_skip" });
    for (const bypass of ["pull_requests_only", "exempt"]) {
      const get = pub({ ...rules, "repos/owner/public-repo/rulesets/42": json({ id: 42, enforcement: "active", current_user_can_bypass: bypass }) });
      expect(await readGithubProtection(get, PUBLIC)).toMatchObject({ state: "unprotected", reason: "login_can_skip" });
    }
    const unreadable = pub({ ...rules, "repos/owner/public-repo/rulesets/42": refused(404, "Not Found") });
    expect(await readGithubProtection(unreadable, PUBLIC)).toMatchObject({ state: "unknown", reason: "skip_unknown" });
    const silent = pub({ ...rules, "repos/owner/public-repo/rulesets/42": json({ id: 42, enforcement: "active", current_user_can_bypass: "sometimes" }) });
    expect(await readGithubProtection(silent, PUBLIC)).toMatchObject({ state: "unknown", reason: "skip_unknown" });
  });

  it("a ruleset that is not active does not bind; one that does not say is not known", async () => {
    const rules = { "repos/owner/public-repo/rules/branches/main?per_page=100": ok("github-rules-required.handmade.json") };
    for (const enforcement of ["evaluate", "disabled"]) {
      const get = pub({ ...rules, "repos/owner/public-repo/rulesets/42": json({ id: 42, enforcement, current_user_can_bypass: "never" }) });
      expect(await readGithubProtection(get, PUBLIC)).toMatchObject({ state: "unprotected", reason: "checks_not_enforced" });
    }
    for (const enforcement of [undefined, "Active", 1]) {
      const get = pub({ ...rules, "repos/owner/public-repo/rulesets/42": json({ id: 42, enforcement, current_user_can_bypass: "never" }) });
      expect(await readGithubProtection(get, PUBLIC)).toMatchObject({ state: "unknown", reason: "skip_unknown" });
    }
  });

  it("classic checks count only when classic protection is enabled: 'protected' alone may come from a ruleset", async () => {
    // The recorded public branch: protected true from a ruleset, protection.enabled false, nothing required.
    expect(await readGithubProtection(pub(), PUBLIC)).toMatchObject({ state: "unprotected", reason: "no_required_check" });
    const rulesetOnly = json({ name: "main", protected: true, protection: { enabled: false, required_status_checks: { enforcement_level: "everyone", contexts: ["ci"], checks: [{ context: "ci", app_id: 1 }] } } });
    expect(await readGithubProtection(pub({ "repos/owner/public-repo/branches/main": rulesetOnly }), PUBLIC)).toMatchObject({ state: "unprotected", reason: "no_required_check" });
    for (const enabled of [undefined, "true", 1]) {
      const odd = json({ name: "main", protected: true, protection: { enabled, required_status_checks: { enforcement_level: "everyone", contexts: ["ci"], checks: [] } } });
      expect(await readGithubProtection(pub({ "repos/owner/public-repo/branches/main": odd }), PUBLIC)).toMatchObject({ state: "unknown", reason: "unreadable" });
    }
  });

  it("checks enforced for everyone with an empty list are not protection", async () => {
    const empty = branchWith({ enforcement_level: "everyone", contexts: [], checks: [] });
    expect(await readGithubProtection(pub({ "repos/owner/public-repo/branches/main": empty }), PUBLIC)).toMatchObject({ state: "unprotected", reason: "no_required_check" });
  });

  it("one source with a binding check is enough; without one, a source that cannot be read makes it not known", async () => {
    const classic = { "repos/owner/public-repo/branches/main": ok("github-classic-required.handmade.json") };
    expect(await readGithubProtection(pub({ ...classic, "repos/owner/public-repo/rules/branches/main?per_page=100": refused(403, "Upgrade to GitHub Pro") }), PUBLIC)).toMatchObject({ state: "protected" });
    expect(await readGithubProtection(pub({ "repos/owner/public-repo/rules/branches/main?per_page=100": refused(500, "Server Error") }), PUBLIC)).toMatchObject({ state: "unknown", reason: "rules_unreadable" });
  });

  it("keeps at most 20 check names of at most 200 characters, and counts the rest", async () => {
    const names = Array.from({ length: 25 }, (_, i) => `check-${i}-${"x".repeat(i === 0 ? 300 : 1)}`);
    const answer = await readGithubProtection(pub({ "repos/owner/public-repo/branches/main": branchWith({ enforcement_level: "everyone", contexts: names, checks: [] }) }), PUBLIC);
    expect(answer.required_checks).toHaveLength(20);
    expect(answer.checks_left_out).toBe(5);
    expect(answer.required_checks?.[0]).toHaveLength(200);
    expect(ProtectionAnswer.safeParse(answer).success).toBe(true);
  });
});

describe("hostile and malformed answers are not known, never protected", () => {
  const cases: [string, Record<string, ApiAnswer>, string][] = [
    ["HTML instead of JSON", { "repos/owner/public-repo": { status: 200, body: "<html><body>Sign in</body></html>" } }, "unreadable"],
    ["a list instead of an object", { "repos/owner/public-repo": json([]) }, "unreadable"],
    ["a redirect to another project (moved or renamed)", { "repos/owner/public-repo": repoWith({ full_name: "evil/public-repo" }) }, "answer_changed_project"],
    ["no default branch", { "repos/owner/public-repo": repoWith({ default_branch: null }) }, "branch_unknown"],
    ["a default branch that gh could read as an option", { "repos/owner/public-repo": repoWith({ default_branch: "-X" }) }, "branch_unknown"],
    ["a default branch with a placeholder and a path", { "repos/owner/public-repo": repoWith({ default_branch: "{owner}/../x" }) }, "branch_unknown"],
    ["protected as a string", { "repos/owner/public-repo/branches/main": json({ name: "main", protected: "yes" }) }, "unreadable"],
    ["the answer of another branch", { "repos/owner/public-repo/branches/main": json({ name: "dev", protected: true, protection: { required_status_checks: { enforcement_level: "everyone", contexts: ["ci"], checks: [] } } }) }, "unreadable"],
    ["protected without its required checks", { "repos/owner/public-repo/branches/main": json({ name: "main", protected: true }) }, "unreadable"],
    ["check names of the wrong type", { "repos/owner/public-repo/branches/main": branchWith({ enforcement_level: "everyone", contexts: [1, 2], checks: [] }) }, "unreadable"],
    ["an enforcement level nobody knows", { "repos/owner/public-repo/branches/main": branchWith({ enforcement_level: "mostly", contexts: ["ci"], checks: [] }) }, "unreadable"],
    ["rules that are not a list", { "repos/owner/public-repo/rules/branches/main?per_page=100": json({ rules: [] }) }, "unreadable"],
    ["a required check rule without its list", { "repos/owner/public-repo/rules/branches/main?per_page=100": json([{ type: "required_status_checks", ruleset_id: 1 }]) }, "unreadable"],
    ["a full page of rules", { "repos/owner/public-repo/rules/branches/main?per_page=100": json(Array.from({ length: 100 }, () => ({ type: "deletion", ruleset_id: 1 }))) }, "too_many_rules"],
    ["a refusal", { "repos/owner/public-repo": refused(403, "Resource not accessible by integration") }, "forge_refused"],
    ["not found", { "repos/owner/public-repo": refused(404, "Not Found") }, "not_found"],
    ["no answer at all (too large, timed out, not installed)", { "repos/owner/public-repo": { status: 0, body: "", error: "the answer was larger than 1024 KB" } }, "failed"],
  ];
  it.each(cases)("%s", async (_name, over, reason) => {
    const answer = await readGithubProtection(pub(over), PUBLIC);
    expect(answer).toMatchObject({ state: "unknown", reason });
    expect(ProtectionAnswer.safeParse(answer).success).toBe(true);
  });

  it("keeps only the forge's message as the detail, cleaned and cut", async () => {
    const message = `\u202eevil\u0007 ${"x".repeat(1000)}`;
    const answer = await readGithubProtection(pub({ "repos/owner/public-repo": refused(403, message) }), PUBLIC);
    expect(answer.detail?.length).toBe(300);
    expect([...(answer.detail ?? "")].some((c) => c === "\u202e" || c === "\u0007")).toBe(false);
  });
});

describe("one deadline for a whole read", () => {
  it("a forge that does not answer in time gives 'the forge did not answer in time', and no call starts after the deadline", async () => {
    const asked: string[] = [];
    const slow: ApiGet = (endpoint) => {
      asked.push(endpoint);
      return new Promise((resolve) => setTimeout(() => resolve(ok("github-public-repo.json")), 60));
    };
    expect(await withDeadline((get) => readGithubProtection(get, PUBLIC), slow, 30)).toEqual({ state: "unknown", reason: "timed_out" });
    await new Promise((r) => setTimeout(r, 100));
    expect(asked).toEqual(["repos/owner/public-repo"]);
    expect(PROTECTION_DEADLINE_MS).toBeLessThan(PROTECTION_SERVER_WAIT_MS);
  });

  it("a fast read is passed through", async () => {
    expect(await withDeadline((get) => readGithubProtection(get, PUBLIC), pub(), 5_000)).toMatchObject({ state: "unprotected" });
  });
});

describe("GitLab, from the docs (not measured; the runner does not use it yet)", () => {
  it("is switched off until it is measured on a real instance", () => {
    expect(GITLAB_READER_VERIFIED).toBe(false);
  });

  const ID = "projects/group%2Fsub%2Fsolar";
  const lab = (over: Record<string, ApiAnswer> = {}) => forge({ [ID]: ok("gitlab-project.handmade.json"), [`${ID}/protected_branches/main`]: ok("gitlab-protected-branch.handmade.json"), ...over });
  const projectWith = (over: Record<string, unknown>) => json({ ...(JSON.parse(fixture("gitlab-project.handmade.json")) as object), ...over });

  it("a protected default branch and a pipeline that must succeed is protected, with the pipeline as the check", async () => {
    const get = lab();
    expect(await readGitlabProtection(get, "group/sub/solar")).toEqual({ state: "protected", required_checks: [GITLAB_PIPELINE_CHECK], branch: "main" });
    expect(get.asked).toEqual([ID, `${ID}/protected_branches/main`]);
  });

  it("no pipeline required, or a skipped pipeline allowed, is not protected", async () => {
    expect(await readGitlabProtection(lab({ [ID]: projectWith({ only_allow_merge_if_pipeline_succeeds: false }) }), "group/sub/solar")).toMatchObject({ state: "unprotected", reason: "pipeline_not_required" });
    expect(await readGitlabProtection(lab({ [ID]: projectWith({ allow_merge_on_skipped_pipeline: true }) }), "group/sub/solar")).toMatchObject({ state: "unprotected", reason: "skipped_pipeline_allowed" });
  });

  it("a 404 for the protected branch, a missing field and another project are not known", async () => {
    expect(await readGitlabProtection(lab({ [`${ID}/protected_branches/main`]: refused(404, "404 Not Found") }), "group/sub/solar")).toMatchObject({ state: "unknown", reason: "not_found" });
    expect(await readGitlabProtection(lab({ [ID]: projectWith({ only_allow_merge_if_pipeline_succeeds: undefined }) }), "group/sub/solar")).toMatchObject({ state: "unknown", reason: "unreadable" });
    expect(await readGitlabProtection(lab({ [ID]: projectWith({ allow_merge_on_skipped_pipeline: "no" }) }), "group/sub/solar")).toMatchObject({ state: "unknown", reason: "unreadable" });
    expect(await readGitlabProtection(lab({ [ID]: projectWith({ path_with_namespace: "other/solar" }) }), "group/sub/solar")).toMatchObject({ state: "unknown", reason: "answer_changed_project" });
    expect(await readGitlabProtection(lab({ [ID]: { status: 200, body: "<html>" } }), "group/sub/solar")).toMatchObject({ state: "unknown", reason: "unreadable" });
  });
});

describe("read only", () => {
  const WRITE_FLAGS = /^(?:-X|--method(?:=.*)?|-f|-F|--field(?:=.*)?|--raw-field(?:=.*)?|--input(?:=.*)?|--form(?:=.*)?|-H|--header(?:=.*)?|--paginate|-p|--preview(?:=.*)?)$/;
  const checkArgs = (args: string[]) => {
    expect(args.slice(0, 3)).toEqual(["api", "--method", "GET"]);
    const rest = args.slice(3);
    expect(rest.filter((a) => WRITE_FLAGS.test(a))).toEqual([]);
    expect(rest.filter((a) => a.startsWith("-") && !a.startsWith("--hostname="))).toEqual([]);
    const endpoint = rest.at(-1) ?? "";
    expect(endpoint).toMatch(/^(?:user$|(?:repos|projects)\/)/);
    expect(endpoint).not.toMatch(/[{}:\s]/);
  };

  it("every endpoint the readers build, also from hostile names, is a GET with no field, body or other method", async () => {
    const branches = ["main", "-X", "--method=POST", "{owner}", ":id", "a b", "release/1.0", "x?per_page=1&method=POST", "a%2F..", "é", "\u202emain"];
    for (const branch of branches) {
      for (const read of [
        () => readGithubProtection(pub({ "repos/owner/public-repo": repoWith({ default_branch: branch }) }), PUBLIC),
        () => readGitlabProtection(forge({ "projects/group%2Fsolar": json({ path_with_namespace: "group/solar", default_branch: branch, only_allow_merge_if_pipeline_succeeds: true, allow_merge_on_skipped_pipeline: false }) }), "group/solar"),
      ]) {
        // forge() checks each endpoint with readOnlyApiArgs; a refused one throws.
        await expect(read()).resolves.toMatchObject({ state: expect.stringMatching(/^(protected|unprotected|unknown)$/) });
      }
    }
    for (const endpoint of ["user", "repos/o/r", "repos/o/r/branches/release/1.0", "projects/a%2Fb/protected_branches/main", "repos/o/r/rules/branches/main?per_page=100"]) {
      checkArgs(readOnlyApiArgs(endpoint, "github.com"));
      checkArgs(readOnlyApiArgs(endpoint));
    }
    for (const bad of ["-X", "--method=POST", "repos/{owner}/{repo}", "projects/:id", "repos/o/r -f x=1", "repos/o/r\n", "user/emails", "users/x", "user?per_page=1", "graphql", "repos/o/r?method=POST&x", "/repos/o/r"]) {
      expect(() => readOnlyApiArgs(bad)).toThrow(/refusing to pass the endpoint/);
    }
    expect(() => readOnlyApiArgs("repos/o/r", "-X")).toThrow(/refusing to pass the host/);
  });

  describe("through the real CLI wrappers, with a stub", () => {
    let dir: string;
    beforeEach(() => {
      dir = realpathSync(mkdtempSync(join(tmpdir(), "brt-protection-cli-")));
    });
    afterEach(() => removeTree(dir));

    // A stub CLI that records its arguments and GH_HOST, and prints what the test put next to it.
    const stub = (name: string, script: string): string => {
      const bin = join(dir, name);
      writeFileSync(bin, `#!/usr/bin/env bash\nd="$(dirname "$0")"\n( IFS=$'\\x1f'; printf '%s\\n' "$*" ) >>"$d/calls"\nprintf '%s\\n' "\${GH_HOST-unset} \${GITLAB_HOST-unset} $PWD" >>"$d/env"\n${script}\n`);
      chmodSync(bin, 0o755);
      return bin;
    };
    const calls = () => readFileSync(join(dir, "calls"), "utf8").trim().split("\n").map((line) => line.split("\x1f"));

    it("gh: exactly api --method GET --hostname=<host> <endpoint>, outside any clone, with GH_HOST", async () => {
      const bin = stub("gh", `echo '{"ok":true}'`);
      expect(await ghApiGet(bin, "github.com")("repos/o/r")).toEqual({ status: 200, body: '{"ok":true}\n' });
      expect(calls()).toEqual([["api", "--method", "GET", "--hostname=github.com", "repos/o/r"]]);
      expect(readFileSync(join(dir, "env"), "utf8")).toMatch(/^github\.com unset /);
      for (const call of calls()) checkArgs(call);
    });

    it("gh: an HTTP error gives its status, the body and the last line; a huge answer, a missing CLI and a hang give status 0", async () => {
      const bin = stub("gh", `cat "$d/body"; echo "gh: Upgrade to GitHub Pro or make this repository public to enable this feature. (HTTP 403)" >&2; exit 1`);
      writeFileSync(join(dir, "body"), fixture("github-private-rules.403.json"));
      expect(await ghApiGet(bin, "github.com")("repos/o/r")).toMatchObject({ status: 403, error: "gh: Upgrade to GitHub Pro or make this repository public to enable this feature. (HTTP 403)" });
      const huge = stub("gh-huge", `head -c ${MAX_ANSWER_BYTES + 10} /dev/zero | tr '\\0' 'x'`);
      expect(await ghApiGet(huge, "github.com")("repos/o/r")).toMatchObject({ status: 0, error: "the answer was larger than 1024 KB" });
      expect(await ghApiGet(join(dir, "missing"), "github.com")("repos/o/r")).toMatchObject({ status: 0 });
      const html = stub("gh-html", `echo '<html><body>proxy login</body></html>'`);
      expect(await readGithubProtection(ghApiGet(html, "github.com"), "o/r")).toMatchObject({ state: "unknown", reason: "unreadable" });
    });

    it("glab: exactly api --method GET [--hostname=<host>] <endpoint>, in an empty folder of its own", async () => {
      const bin = stub("glab", `echo '{}'`);
      await glabApiGet(bin, "gitlab.example.com")("projects/g%2Fp");
      await glabApiGet(bin, undefined)("projects/g%2Fp");
      expect(calls()).toEqual([
        ["api", "--method", "GET", "--hostname=gitlab.example.com", "projects/g%2Fp"],
        ["api", "--method", "GET", "projects/g%2Fp"],
      ]);
      for (const call of calls()) checkArgs(call);
      const where = readFileSync(join(dir, "env"), "utf8").trim().split("\n");
      expect(where[0]).toMatch(/^unset gitlab\.example\.com .*brt-glab-/);
    });
  });
});

describe("the forge.protection frame", () => {
  let root: string;
  let repo: GitFixture;
  let hub: FakeHub;
  let bin: string;
  const runners: Runner[] = [];
  const PROJECT = { forge: "github", host: "github.com", path: "acmeco/solar" };

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "brt-protection-")));
    repo = makeRepo(root, { "README.md": "hi\n" });
    execFileSync("git", ["-C", repo.source, "remote", "set-url", "origin", "git@github.com:acmeco/solar.git"], { env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });
    const ws = join(root, "ws");
    mkdirSync(join(ws, "agent-docs"), { recursive: true });
    writeFileSync(join(ws, "agent-docs", "workflow.env"), `DEFAULT_BRANCH="main"\nTICKET_KEY="GH"\nREPOS=(\n  "solar|solar|acmeco/solar"\n)\n`);
    mkdirSync(join(root, "bin"));
    bin = join(root, "bin", "gh");
    // Answers from the recorded public repo, renamed to the project of this test.
    const answers = join(root, "answers");
    mkdirSync(answers);
    const own = (name: string) => fixture(name).replaceAll("owner/public-repo", "acmeco/solar").replaceAll('"public-repo"', '"solar"');
    writeFileSync(join(answers, "repos_acmeco_solar"), own("github-public-repo.json"));
    writeFileSync(join(answers, "repos_acmeco_solar_branches_main"), own("github-public-branch.json"));
    writeFileSync(join(answers, "repos_acmeco_solar_rules_branches_main@per_page=100"), own("github-public-rules.json"));
    writeFileSync(
      bin,
      `#!/usr/bin/env bash\nd="$(dirname "$0")"\n( IFS=$'\\x1f'; printf '%s\\n' "$*" ) >>"$d/calls"\nkey="$(printf '%s' "\${@: -1}" | tr '/?' '_@')"\nif [[ -f "${answers}/$key" ]]; then cat "${answers}/$key"; else echo '{"message":"Not Found"}'; echo "gh: Not Found (HTTP 404)" >&2; exit 1; fi\n`,
    );
    chmodSync(bin, 0o755);
    hub = new FakeHub();
    const runner = createRunner({
      config: { server_url: hub.url, token: TOKEN, machine_id: "m1", hostname: "h", labels: [], state_dir: join(root, "state"), capacity: 1, workspace_ttl_days: 7, fetch_timeout_ms: 5000 },
      repos: new Map([["solar", repo.source]]),
      workspace_root: ws,
      gh: bin,
      driver: createFakeDriver({ messages: [] }),
      hub: { heartbeatMs: 50, backoffMinMs: 20, backoffMaxMs: 40 },
      log: () => {},
    });
    runners.push(runner);
    runner.start();
  });

  afterEach(async () => {
    await Promise.all(runners.splice(0).map((r) => r.stop()));
    await hub.close();
    removeTree(root);
  });

  type Read = Extract<RunnerFrame, { type: "protection.read" }>;
  const ask = (id: string, over: Partial<Extract<ServerFrame, { type: "forge.protection" }>> = {}): Promise<Read> =>
    hub.ask({ type: "forge.protection", request_id: id, repo: "solar", project: PROJECT, ...over } as ServerFrame, "protection.read", (f) => f.request_id === id);
  const ghCalls = (): string[][] => {
    try {
      return readFileSync(join(root, "bin", "calls"), "utf8").trim().split("\n").map((line) => line.split("\x1f"));
    } catch {
      return [];
    }
  };

  it("says the capability, and answers for the bound project with GET reads only", async () => {
    expect(await ask("r1")).toEqual({ type: "protection.read", request_id: "r1", state: "unprotected", reason: "no_required_check", branch: "main" });
    const hello = hub.frames.find((f) => f.type === "hello");
    expect(hello?.type === "hello" && hello.capabilities).toContain(FORGE_PROTECTION);
    expect(ghCalls().map((c) => c.slice(0, 4))).toEqual([
      ["api", "--method", "GET", "--hostname=github.com"],
      ["api", "--method", "GET", "--hostname=github.com"],
      ["api", "--method", "GET", "--hostname=github.com"],
    ]);
    // Nothing of a run: no command result, no event.
    expect(hub.frames.filter((f) => f.type === "command.result" || f.type === "events")).toEqual([]);
  });

  it("asks the forge nothing when the project is not the runner's own origin of the alias, or the alias is not its repo", async () => {
    expect(await ask("r2", { project: { ...PROJECT, path: "evil/solar" } })).toMatchObject({ state: "unknown", reason: "project_differs" });
    expect(await ask("r3", { project: { ...PROJECT, host: "github.example.com" } })).toMatchObject({ state: "unknown", reason: "project_differs" });
    expect(await ask("r4", { repo: "web" })).toMatchObject({ state: "unknown", reason: "not_this_repo" });
    expect(ghCalls()).toEqual([]);
  });
});
