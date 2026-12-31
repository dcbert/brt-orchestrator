import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { ADVICE_LIMITS, applySettingsUpdate, SettingsUpdate, type AdviceEntry, type AdviceLog, type Settings } from "@brt/protocol";
import { BY_SERVER } from "../access/access-log.ts";
import { createServer } from "../http/server.ts";
import { Store } from "../store/store.ts";
import { api, connectFeed, login } from "../testing/test-support.ts";

const TOKEN = "ui-token-for-advice-tests";
const cleanup: (() => unknown)[] = [];
afterEach(async () => {
  for (const done of cleanup.splice(0).reverse()) await done();
});

async function start() {
  const server = await createServer({ auth: { mode: "on", uiToken: TOKEN }, runnerToken: "runner-token-for-advice-tests", dbPath: ":memory:" });
  cleanup.push(() => server.close());
  const cookie = await login(server.url, TOKEN);
  const call = <T = { error: string }>(method: string, path: string, body?: unknown, as: string | undefined = cookie) => api<T>(server.url, method, path, body, as);
  return { url: server.url, cookie, call, log: async () => (await call<AdviceLog>("GET", "/api/advice")).body };
}

const tempDb = () => {
  const dir = mkdtempSync(join(tmpdir(), "brt-advice-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, "orchestrator.sqlite");
};

const key = { rule: "cost.no_limit", subject: "ticket runs of solar" };

describe("the log of the suggestions advisor", () => {
  it("is empty at first, counts a subject once per entry, and lists what was dismissed until it is shown again", async () => {
    const { call, log } = await start();
    expect(await log()).toEqual({ dismissed: [], counts: {} });
    for (const entry of ["shown", "shown", "expired", "expired", "dismissed"]) expect((await call("POST", "/api/advice/log", { ...key, entry })).status).toBe(204);
    await call("POST", "/api/advice/log", { ...key, subject: "ticket runs of web", entry: "shown" });
    expect(await log()).toEqual({ dismissed: [{ ...key, at: expect.any(String) }], counts: { "cost.no_limit": { shown: 2, accepted: 0, dismissed: 1, expired: 0 } } });
    for (let i = 0; i < 2; i++) expect((await call("POST", "/api/advice/show-again", key)).status).toBe(204);
    expect(await log()).toEqual({ dismissed: [], counts: { "cost.no_limit": { shown: 2, accepted: 0, dismissed: 0, expired: 0 } } });
  });

  it("gives the same counts in whatever order the entries of one suggestion arrive", () => {
    const orders: AdviceEntry[][] = [["shown", "expired", "accepted"], ["accepted", "expired", "shown"], ["expired", "accepted"], ["accepted"]];
    for (const order of orders) {
      const store = new Store(":memory:");
      for (const entry of order) store.recordAdvice({ ...key, entry });
      expect(store.adviceLog().counts, order.join()).toEqual({ "cost.no_limit": { shown: 1, accepted: 1, dismissed: 0, expired: 0 } });
      store.close();
    }
  });

  it("keeps a limited number of rows, and drops the oldest first", () => {
    const store = new Store(":memory:");
    for (let i = 0; i < ADVICE_LIMITS.dismissed + 2; i++) store.recordAdvice({ ...key, subject: `repo r${i}`, entry: "dismissed" });
    const { dismissed } = store.adviceLog();
    expect(dismissed).toHaveLength(ADVICE_LIMITS.dismissed);
    expect([dismissed[0]?.subject, dismissed.at(-1)?.subject]).toEqual([`repo r${ADVICE_LIMITS.dismissed + 1}`, "repo r2"]);
    for (let i = 0; i < ADVICE_LIMITS.entries + 1; i++) store.recordAdvice({ ...key, subject: `repo s${i}`, entry: "shown" });
    expect(store.adviceLog().counts).toEqual({ "cost.no_limit": { shown: ADVICE_LIMITS.entries, accepted: 0, dismissed: ADVICE_LIMITS.dismissed, expired: 0 } });
    store.close();
  });

  it("needs the login, and refuses anything but a rule id, a subject and a known entry", async () => {
    const { url, call } = await start();
    expect((await api(url, "GET", "/api/advice")).status).toBe(401);
    expect((await api(url, "POST", "/api/advice/log", { ...key, entry: "shown" })).status).toBe(401);
    for (const body of [{ ...key, entry: "used" }, { ...key }, { rule: "__proto__", subject: "x", entry: "shown" }, { ...key, subject: "", entry: "shown" }, { ...key, entry: "shown", text: "free text" }, { ...key, subject: "repo a\nb", entry: "shown" }, { ...key, subject: "repo a\u202eb", entry: "dismissed" }, { ...key, subject: "repo a\u200bb", entry: "shown" }]) {
      expect((await call("POST", "/api/advice/log", body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await call("GET", "/api/advice/log")).status).toBe(405);
    expect((await call("DELETE", "/api/advice")).status).toBe(405);
    expect((await call("GET", "/api/advice/other")).status).toBe(404);
  });
});

describe("Settings.advice", () => {
  const advice = { enabled: false, rules: { "cost.no_limit": false, "queue.slot_limit": true } };

  it("is absent until a save, reaches the feed, and stays when an older page saves without it", async () => {
    const { url, call, cookie } = await start();
    const feed = await connectFeed(url, cookie);
    cleanup.push(() => feed.ws.close());
    expect((await call<Settings>("GET", "/api/settings")).body.advice).toBeUndefined();
    expect((await call<Settings>("PUT", "/api/settings", { advice })).body.advice).toEqual(advice);
    const frame = await feed.frames.take((f) => f.type === "settings" && f.settings.advice !== undefined);
    expect(frame).toMatchObject({ settings: { advice } });
    expect((await call<Settings>("PUT", "/api/settings", { repo_limits: { solar: 1 } })).body).toMatchObject({ advice, repo_limits: { solar: 1 } });
    expect((await call<Settings>("GET", "/api/settings")).body.advice).toEqual(advice);
  });

  it("an older page that saves loses no projects, presets, notice or switches, and a refused save changes nothing", () => {
    const store = new Store(":memory:");
    cleanup.push(() => store.close());
    const preset = { id: "small", name: "Small", review: false, fix_rounds: 1, review_rounds: 0 };
    const own = { projects: [{ id: "alpha", name: "Alpha", colour: "blue" as const, repos: ["solar"], workspaces: [], default_preset: "small" }], presets: [preset], change_request_notice: true, advice, new_run_cost_limit_usd: null };
    store.putSettings(applySettingsUpdate(store.getSettings(), { ...SettingsUpdate.parse({ version: 0 }), ...own }));
    expect(store.getSettings()).toMatchObject(own);
    store.putSettings(applySettingsUpdate(store.getSettings(), SettingsUpdate.parse({ repo_limits: { solar: 1 } })));
    const saved = store.getSettings();
    expect(saved).toMatchObject({ ...own, repo_limits: { solar: 1 } });
    const other = { ...saved, projects: [], presets: [], change_request_notice: false, advice: { enabled: true, rules: {} } };
    expect(() => store.putSettings(other, { ...BY_SERVER, check: () => { throw new Error("logged out"); } })).toThrow("logged out");
    expect(store.getSettings()).toEqual(saved);
  });

  it.each([null, 25])("keeps the default cost limit %s through a downgrade to an older server and an upgrade", (limit) => {
    const path = tempDb();
    const store = new Store(path);
    store.putSettings({ ...store.getSettings(), new_run_cost_limit_usd: limit });
    store.close();
    const raw = new DatabaseSync(path);
    raw.prepare("UPDATE settings SET data = ?").run(JSON.stringify({ repo_limits: {}, templates: [], version: 9 }));
    raw.close();
    const again = new Store(path);
    expect(again.getSettings().new_run_cost_limit_usd).toBe(limit);
    again.close();
  });

  it("stays, with the dismissed ones, through a downgrade to an older server and an upgrade", () => {
    const path = tempDb();
    const store = new Store(path);
    store.putSettings({ ...store.getSettings(), advice });
    store.recordAdvice({ ...key, entry: "dismissed" });
    store.close();
    const raw = new DatabaseSync(path);
    expect((raw.prepare("SELECT data FROM settings").get() as { data: string }).data).not.toContain("advice");
    // An older server writes the whole document without the field it does not know.
    raw.prepare("UPDATE settings SET data = ?").run(JSON.stringify({ repo_limits: { solar: 1 }, templates: [], version: 9 }));
    raw.close();
    const again = new Store(path);
    expect(again.getSettings()).toMatchObject({ version: 9, repo_limits: { solar: 1 }, advice });
    expect(again.adviceLog().dismissed).toEqual([{ ...key, at: expect.any(String) }]);
    again.close();
  });
});
