import { existsSync, lstatSync, lutimesSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { recordExpiry, sweepKept } from "./kept-files.ts";

const DAY = 86_400_000;
const NOW = Date.UTC(2027, 0, 15);
const PATCH = `From ${"1".repeat(40)} Mon Sep 17 00:00:00 2001\nSubject: [PATCH] feat: x\n`;

let state: string;
let folder: string;
let warnings: string[];

const file = (name: string): string => join(folder, name);
const sweep = (now: number, days: number | null = 90): void => sweepKept(state, days, (message) => warnings.push(message), now);
const record = (name: string): { made_at: string; expires_at: string; due_since?: string } => JSON.parse(readFileSync(file(`${name}.json`), "utf8")) as { made_at: string; expires_at: string; due_since?: string };

const iso = (time: number): string => new Date(time).toISOString();

// As a file that was written at `now` of the worker's clock.
function put(name: string, now: number, text = PATCH): void {
  writeFileSync(file(name), text);
  lutimesSync(file(name), new Date(now), new Date(now));
}

function keep(name = "r1.patch", now = NOW, days: number | null = 90): string | undefined {
  const expires = recordExpiry(file(name), days, now);
  put(name, now);
  return expires;
}

beforeEach(() => {
  state = mkdtempSync(join(tmpdir(), "brt-kept-"));
  folder = join(state, "kept");
  mkdirSync(folder);
  warnings = [];
});
afterEach(() => rmSync(state, { recursive: true, force: true }));

describe("the files of kept changes", () => {
  it("are removed a day after the first sweep that finds their date passed, whatever the setting is by then", () => {
    expect(keep()).toBe(iso(NOW + 90 * DAY));
    sweep(NOW + 90 * DAY - 1);
    sweep(NOW + 89 * DAY, 1);
    expect(record("r1.patch").due_since).toBeUndefined();
    sweep(NOW + 90 * DAY);
    expect(record("r1.patch").due_since).toBe(iso(NOW + 90 * DAY));
    sweep(NOW + 91 * DAY - 1);
    expect(existsSync(file("r1.patch"))).toBe(true);
    sweep(NOW + 91 * DAY);
    expect(readdirSync(folder)).toEqual([]);
    expect(warnings).toEqual([]);
  });

  it("are not removed by one sweep with a clock far ahead", () => {
    keep();
    sweep(Date.UTC(2099, 0, 1));
    sweep(NOW + 1000);
    expect(record("r1.patch")).toEqual({ made_at: iso(NOW), expires_at: iso(NOW + 90 * DAY) });
  });

  it.each([
    ["in the future", iso(NOW + 500 * DAY)],
    ["no plain date", "2027"],
    ["before the date of the file", iso(NOW)],
  ])("count a mark that is %s as no mark", (_name, due_since) => {
    keep();
    writeFileSync(file("r1.patch.json"), JSON.stringify({ made_at: iso(NOW), expires_at: iso(NOW + 90 * DAY), due_since }));
    sweep(NOW + 100 * DAY);
    expect(record("r1.patch").due_since).toBe(iso(NOW + 100 * DAY));
  });

  it("start their time again when the record is of another time than the file", () => {
    keep();
    writeFileSync(file("r1.patch.json"), JSON.stringify({ made_at: iso(NOW - 3 * DAY), expires_at: iso(NOW - 2 * DAY), due_since: iso(NOW - 2 * DAY) }));
    sweep(NOW);
    expect(record("r1.patch")).toEqual({ made_at: iso(NOW), expires_at: iso(NOW + 90 * DAY) });
  });

  it("removes what a crash left after a day, and nothing else that ends in .part", () => {
    const left = ["r1.patch.part", "r2.patch.json.part", "r3.patch.part"] as const;
    put(left[0], NOW);
    put(left[1], NOW, '{"made_at":"20');
    put(left[2], NOW, "");
    put("mine.patch.part", NOW, "diff --git a/x b/x\n");
    put("notes.part", NOW);
    symlinkSync(file("notes.part"), file("link.patch.part"));
    sweep(NOW + DAY);
    expect(readdirSync(folder)).toHaveLength(6);
    sweep(NOW + DAY + 1);
    expect(readdirSync(folder).sort()).toEqual(["link.patch.part", "mine.patch.part", "notes.part"]);
  });

  it("are not removed while the setting is off, and a file made then gets no date", () => {
    keep();
    expect(keep("r2.patch", NOW, null)).toBeUndefined();
    sweep(NOW + 1000 * DAY, null);
    expect(readdirSync(folder).sort()).toEqual(["r1.patch", "r1.patch.json", "r2.patch"]);
  });

  it("start their time at the first sweep when an older version kept them", () => {
    put("old.patch", NOW - 400 * DAY);
    sweep(NOW);
    expect(record("old.patch")).toEqual({ made_at: new Date(NOW).toISOString(), expires_at: new Date(NOW + 90 * DAY).toISOString() });
    sweep(NOW + 89 * DAY);
    expect(existsSync(file("old.patch"))).toBe(true);
    sweep(NOW + 90 * DAY);
    sweep(NOW + 91 * DAY);
    expect(readdirSync(folder)).toEqual([]);
  });

  it.each([
    ["is no JSON", "{"],
    ["has no date", "{}"],
    ["comes from a clock that was not set", JSON.stringify({ made_at: "1970-01-01T00:00:00.000Z", expires_at: "1970-04-01T00:00:00.000Z" })],
    ["ends before it starts", JSON.stringify({ made_at: new Date(NOW).toISOString(), expires_at: "2026-12-02T00:00:00.000Z" })],
  ])("start their time again when the record %s", (_name, text) => {
    keep();
    writeFileSync(file("r1.patch.json"), text);
    sweep(NOW + DAY);
    expect(existsSync(file("r1.patch"))).toBe(true);
    expect(record("r1.patch").expires_at).toBe(new Date(NOW + 91 * DAY).toISOString());
  });

  it("get no date from a sweep whose clock is behind the file", () => {
    put("old.patch", NOW);
    sweep(NOW - 30 * DAY);
    expect(existsSync(file("old.patch.json"))).toBe(false);
    expect(lstatSync(file("old.patch")).mtimeMs).toBe(NOW);
    sweep(NOW + DAY);
    expect(record("old.patch").expires_at).toBe(iso(NOW + 91 * DAY));
  });

  it("are neither dated nor removed while the clock of the worker is not set", () => {
    keep();
    expect(keep("r2.patch", 0)).toBeUndefined();
    sweep(0);
    expect(readdirSync(folder).sort()).toEqual(["r1.patch", "r1.patch.json", "r2.patch"]);
  });

  it("leaves what BRT did not make, and follows no link", () => {
    const outside = join(state, "outside.patch");
    writeFileSync(outside, PATCH);
    symlinkSync(outside, file("link.patch"));
    writeFileSync(file("notes.txt"), "mine\n");
    writeFileSync(file("mine.patch"), "diff --git a/x b/x\n");
    mkdirSync(file("folder.patch"));
    put("other.patch", NOW);
    symlinkSync(outside, file("other.patch.json"));
    writeFileSync(file("data.patch.json"), "{}");
    sweep(NOW);
    sweep(NOW + 1000 * DAY);
    expect(readdirSync(folder).sort()).toEqual(["data.patch.json", "folder.patch", "link.patch", "mine.patch", "notes.txt", "other.patch", "other.patch.json"]);
    expect(lstatSync(file("link.patch")).isSymbolicLink()).toBe(true);
    expect(readFileSync(outside, "utf8")).toBe(PATCH);
  });

  it("does nothing when the folder is a link", () => {
    keep();
    const moved = mkdtempSync(join(tmpdir(), "brt-kept-moved-"));
    rmSync(folder, { recursive: true });
    symlinkSync(moved, folder);
    writeFileSync(join(moved, "old.patch"), PATCH);
    sweep(NOW);
    expect(readdirSync(moved)).toEqual(["old.patch"]);
    rmSync(moved, { recursive: true });
  });

  it("removes the record of a file that is already gone, and needs no folder", () => {
    keep();
    rmSync(file("r1.patch"));
    sweep(NOW);
    expect(readdirSync(folder)).toEqual([]);
    rmSync(folder, { recursive: true });
    sweep(NOW);
    expect(warnings).toEqual([]);
  });
});
