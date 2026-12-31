import { afterEach, describe, expect, it } from "vitest";
import { FORGE_ACTS } from "../testing/local-forge-test-support.ts";
import { World, REPOS, CODES, removeWorlds } from "../testing/test-support-act-in-command.ts";

// The same inside a delivery.

afterEach(removeWorlds);

describe("a person acts inside a command of a workspace run", { timeout: 60_000 }, () => {
  it.each(FORGE_ACTS)("on api, right after its push in a second delivery (%s): web and docs are not pushed", async (act) => {
    const w = new World();
    await w.deliver("one");
    const before = w.heads();
    w.afterPush("api", "o/api", act);
    const { repos, whole } = await w.deliver("two");
    expect(whole).toMatchObject({ ok: false, failed_at: "repos" });
    expect(w.heads().slice(1)).toEqual(before.slice(1));
    expect(repos[0]).toMatchObject({ ok: false, stopped: { code: CODES[act], pushed: true } });
    for (const other of repos.slice(1)) {
      expect(other).toMatchObject({ ok: false, failed_step: "push", error: expect.stringContaining("another repo") });
      expect(other).not.toHaveProperty("stopped");
    }
  });

  it("on api, while the change request of web is opened in the first delivery: none is opened for docs", async () => {
    const w = new World();
    w.forge.personAfter("pr create o/web", "o/api", "close");
    const { repos, whole } = await w.deliver("one");
    expect(whole).toMatchObject({ ok: false, failed_at: "repos" });
    expect(REPOS.map((repo) => w.forge.prs(`o/${repo}`).length)).toEqual([1, 1, 0]);
    expect(repos.map((r) => [r.ok, r.stopped?.change_request])).toEqual([[false, "closed"], [true, undefined], [false, undefined]]);
  });

  it("on api, while brt looks for the change request of docs: none is opened for docs", async () => {
    const w = new World();
    w.forge.personAfter("pr list o/docs", "o/api", "close");
    await w.deliver("one");
    expect(w.forge.startedAfterAct()).toEqual([]);
    expect(w.forge.prs("o/docs")).toEqual([]);
  });

  it("a repo that failed for another reason: an act on it stops the others too and is named", async () => {
    const w = new World();
    w.forge.fail("create_after", "o/api");
    w.forge.personAfter("pr create o/web", "o/api", "close");
    const { repos } = await w.deliver("one");
    expect(w.forge.prs("o/docs")).toEqual([]);
    expect(repos[0]).toMatchObject({ ok: false, stopped: { code: "not_open", change_request: "closed" } });
  });

  it("a repo that failed for another reason and cannot be read keeps that reason, and the others stop", async () => {
    const w = new World();
    w.forge.fail("create_before", "o/api");
    w.forge.failAfter("pr create o/api", "list", "o/api");
    const { repos } = await w.deliver("one");
    expect([w.forge.prs("o/web"), w.forge.prs("o/docs")]).toEqual([[], []]);
    expect(repos[0]).toMatchObject({ ok: false, failed_step: "pr" });
    expect(repos[0]).not.toHaveProperty("stopped");
  });

  it("the change request of an earlier try was opened without an answer and closed: new work in another repo is not pushed", async () => {
    const w = new World();
    w.forge.fail("create_after", "o/web");
    await w.deliver("one");
    w.forge.fail("create_after", "o/web", false);
    w.forge.person("o/web", "close");
    const before = w.heads();
    const { repos } = await w.deliver("two");
    expect(repos[1]).toMatchObject({ ok: false, stopped: { code: "not_open", change_request: "closed" } });
    expect(w.heads()).toEqual(before);
  });
});
