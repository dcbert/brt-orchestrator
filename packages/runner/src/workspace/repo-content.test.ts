import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { RepoGates } from "@brt/protocol";
import { formatDoctorReport, runDoctor } from "../setup/doctor.ts";
import { doctorOutcome } from "../setup/idle-doctor.ts";
import { contentChecks } from "../setup/preflight.ts";
import { chooseGates } from "../setup/propose-gates.ts";
import { gitT } from "../testing/test-support.ts";
import { hub, makeRunner, ofType, repo, root, stateDir, ticketStart, useTicketFixture, writeGates, ws } from "../testing/ticket-test-support.ts";
import { missingContent, missingContentTexts } from "./repo-content.ts";

const POINTER = `version https://git-lfs.github.com/spec/v1\noid sha256:${"a".repeat(64)}\nsize 300000\n`;
const PLAIN_RULE = "*.png -text\n";

// Commits in the seed of the fixture and brings the origin and the checkout to it.
function commit(prepare: (seed: string) => void): void {
  const seed = join(root, "solar-seed");
  prepare(seed);
  gitT(seed, "add", ".");
  gitT(seed, "commit", "-q", "-m", "more");
  gitT(seed, "push", "-q", repo.origin, "main");
  gitT(repo.source, "pull", "-q");
}
const addSubmodule = (seed: string, path = "proto"): void => {
  gitT(seed, "update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},${path}`);
  mkdirSync(join(seed, path), { recursive: true });
  writeFileSync(join(seed, ".gitmodules"), `[submodule "${path}"]\n\tpath = ${path}\n\turl = https://example.invalid/proto.git\n`);
};

describe("content that a run does not get", () => {
  useTicketFixture();

  it("finds the submodules and the pointer files of Git LFS, and nothing in a repo without them", async () => {
    expect(await missingContent(repo.source, "HEAD")).toEqual({ submodules: [], lfs_files: 0 });
    commit((seed) => {
      writeFileSync(join(seed, ".gitattributes"), PLAIN_RULE);
      writeFileSync(join(seed, "looks-like.txt"), POINTER);
    });
    expect(await missingContent(repo.source, "HEAD")).toEqual({ submodules: [], lfs_files: 0 });
    commit((seed) => {
      addSubmodule(seed);
      mkdirSync(join(seed, "data"));
      writeFileSync(join(seed, "data", ".gitattributes"), "*.bin filter=lfs diff=lfs merge=lfs -text\n");
      writeFileSync(join(seed, "data", "calib.bin"), POINTER);
      writeFileSync(join(seed, "looks-like.txt"), "text\n");
    });
    const found = await missingContent(repo.source, "refs/remotes/origin/main");
    expect(found).toEqual({ submodules: ["proto"], lfs_files: 1 });
    expect(missingContentTexts(found)).toEqual([expect.stringMatching(/a git submodule \(proto\), and BRT does not fetch submodules/), expect.stringMatching(/^1 file of this repo is stored with Git LFS/)]);
    expect(missingContentTexts({ submodules: ["a", "b", "c", "d"], lfs_files: 0 })[0]).toContain("4 git submodules (a, b, c and 1 more)");
    expect(missingContentTexts({ submodules: ["a\n[error] x\u001b[2J\u202e\u200b\ufeff"], lfs_files: 0 })[0]).toContain("(a?[error] x?[2J???)");
    expect(await contentChecks("solar", join(repo.source, "gone"), 5000)).toEqual([{ id: "content", repo: "solar", status: "warn", message: expect.stringMatching(/could not look for submodules[^:]*$/), detail: expect.stringMatching(/could not look for submodules[^:]*: ./) }]);
    expect((await contentChecks("solar", repo.source, 5000)).map((check) => [check.id, check.repo, check.status])).toEqual([
      ["content", "solar", "warn"],
      ["content", "solar", "warn"],
    ]);
  });

  const doctor = () => runDoctor({ repo: "solar", repos: new Map([["solar", repo.source]]), workspace_root: ws, kit_root: null, state_dir: stateDir, sandbox: null, run_id: "doctor-1" });
  const CLONE = `git -c init.defaultBranch=main init -q proto && touch proto/x`;

  it("the doctor fails when the setup or a gate leaves files that no run can record, also when every gate passes", async () => {
    commit((seed) => addSubmodule(seed));
    writeGates({ solar: { setup: [{ cmd: CLONE }], gates: [{ id: "unit", cmd: "true" }] } });
    const setup = await doctor();
    expect(setup).toMatchObject({ ok: false, gates: [], not_captured: expect.stringContaining("nested git repository at proto") });
    expect(formatDoctorReport(setup)).toContain("note: this repo has a git submodule (proto)");
    expect(doctorOutcome(setup)).toEqual({ state: "failed", reason: expect.stringContaining("could not record its change") });

    writeGates({ solar: { gates: [{ id: "unit", cmd: "echo x > proto/x" }] } });
    const gate = await doctor();
    expect(gate.gates).toMatchObject([{ status: "passed" }]);
    expect(gate).toMatchObject({ ok: false, not_captured: expect.stringContaining("folder of the submodule proto") });

    writeGates({ solar: { gates: [{ id: "unit", cmd: "true" }] } });
    expect(await doctor()).toMatchObject({ ok: true });
  });

  it("a run stops after such a setup, before an agent is paid, and warns when the repo only has a submodule", async () => {
    commit((seed) => addSubmodule(seed));
    writeGates({ solar: { setup: [{ cmd: CLONE }], gates: [{ id: "unit", cmd: "true" }] } });
    const { fake } = makeRunner();
    expect(await hub.command("c1", ticketStart("r1"))).toMatchObject({ ok: false, error: expect.stringMatching(/no agent was started: the workspace holds a nested git repository at proto/) });
    expect(fake.started).toHaveLength(0);

    writeGates({ solar: { gates: [{ id: "unit", cmd: "true" }] } });
    expect(await hub.command("c2", ticketStart("r2"))).toMatchObject({ ok: true });
    expect(ofType("r2", "log").map((event) => event.message)).toContainEqual(expect.stringContaining("BRT does not fetch submodules"));
  });

  it("the doctor says why the base of a repo without an origin was not fetched", async () => {
    gitT(repo.source, "remote", "remove", "origin");
    writeGates({ solar: { gates: [{ id: "unit", cmd: "true" }] } });
    const text = formatDoctorReport(await doctor());
    expect(text).toMatch(/^base: main at [0-9a-f]{12} \(this repo has no origin, so its own branch is used\)$/m);
    expect(text).not.toContain("unknown error");
  });

  it("does not stop at a package with a repository in a .venv that hides itself, and does without its .gitignore", async () => {
    const source = "mkdir -p .venv/src/pkg && git init -q .venv/src/pkg && touch .venv/src/pkg/a.py";
    const tried = async (setup: string) => await runDoctor({ repo: "solar", repos: new Map([["solar", repo.source]]), workspace_root: ws, kit_root: null, state_dir: stateDir, sandbox: null, entry: RepoGates.parse({ setup: [{ cmd: setup }], gates: [{ id: "ok", cmd: "true" }] }) });
    expect(await tried(`${source} && echo '*' > .venv/.gitignore`)).toMatchObject({ ok: true });
    expect(await tried(source)).toMatchObject({ ok: false, not_captured: expect.stringContaining(".venv/src/pkg") });
  });

  it("keeps no proposed gates whose setup fills a submodule folder", async () => {
    commit((seed) => addSubmodule(seed));
    const entry = RepoGates.parse({ setup: [{ cmd: "echo x > proto/x" }], gates: [{ id: "ok", cmd: "true" }] });
    const report = await runDoctor({ repo: "solar", repos: new Map([["solar", repo.source]]), workspace_root: ws, kit_root: null, state_dir: stateDir, sandbox: null, entry });
    expect(report.error).toContain("submodule proto");
    expect(await chooseGates(entry, report, null)).toBeNull();
    expect(await chooseGates(entry, report, async () => "a")).toBeNull();
  });
});
