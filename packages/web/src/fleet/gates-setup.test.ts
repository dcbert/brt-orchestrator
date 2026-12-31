import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GATE_TEMPLATES } from "@brt/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { initGates } from "../../../runner/src/setup/gate-templates.ts";
import { gatesFilePath, readGatesFile } from "../../../runner/src/gates/gates.ts";
import { addedEntryText, entryOf, errorKey, formErrors, formOf, newFileText, newRow, type GatesForm } from "./gates-setup.ts";

describe("the text of the page and the runner", () => {
  let ws: string;
  beforeEach(() => {
    ws = mkdtempSync(join(tmpdir(), "brt-gates-setup-"));
  });
  afterEach(() => rmSync(ws, { recursive: true, force: true }));

  it.each(GATE_TEMPLATES.map((template) => [template.name, template.entry] as const))("%s unchanged is the file that gates-init writes, and the runner reads it", (name, entry) => {
    expect(initGates(ws, "web", name)).toEqual({ path: gatesFilePath(ws) });
    const written = readFileSync(gatesFilePath(ws), "utf8");
    const form = formOf(entry);
    expect(formErrors(form)).toEqual({});
    expect(newFileText("web", entryOf(form))).toBe(written);
    const read = readGatesFile(ws);

    writeFileSync(gatesFilePath(ws), '{\n  "other": { "gates": [{ "id": "t", "cmd": "make test" }] }\n}\n'.replace("{\n", `{\n${addedEntryText("web", entryOf(form))}`));
    expect(Object.keys(readGatesFile(ws) ?? {})).toEqual(["web", "other"]);
    expect(readGatesFile(ws)?.web).toEqual(read?.web);
  });

  it("an adjusted form is read back by the runner with every field", () => {
    initGates(ws, "web", "go");
    const form: GatesForm = {
      setup: [newRow({ cmd: 'echo "a\\b"\nmake deps', cwd: "app" })],
      gates: [newRow({ id: "unit", cmd: " make test ", cwd: "app/x", seconds: "60", junit: true, required: false })],
    };
    expect(formErrors(form)).toEqual({});
    writeFileSync(gatesFilePath(ws), newFileText("web", entryOf(form)));
    expect(readGatesFile(ws)?.web).toEqual({
      setup: [{ cmd: 'echo "a\\b"\nmake deps', cwd: "app", timeout_ms: 900_000 }],
      gates: [{ id: "unit", cmd: "make test", cwd: "app/x", parser: "junit", required: false, timeout_ms: 60_000 }],
    });
  });
});

describe("formErrors", () => {
  const only = (over: Parameters<typeof newRow>[0]) => {
    const row = newRow({ id: "unit", cmd: "make", ...over });
    return { row, errors: formErrors({ setup: [], gates: [row] }) };
  };

  it.each([
    ["id", { id: "bad id!" }],
    ["id", { id: "" }],
    ["id", { id: "brt:x" }],
    ["cmd", { cmd: "  " }],
    ["seconds", { seconds: "0" }],
    ["seconds", { seconds: "1.5" }],
    ["seconds", { seconds: "soon" }],
    ["cwd", { cwd: "/etc" }],
    ["cwd", { cwd: "../other" }],
    ["cwd", { cwd: ".." }],
    ["cwd", { cwd: "app/../.." }],
    ["cwd", { cwd: "./../x" }],
    ["id", { id: "." }],
    ["id", { id: ".." }],
    ["seconds", { seconds: "2147484" }],
  ] as const)("names the field %s for %j", (field, over) => {
    const { row, errors } = only(over);
    expect(Object.keys(errors)).toEqual([errorKey(row, field)]);
  });

  it.each([{ cwd: "app/../web" }, { cwd: "./app/" }, { cwd: "..app" }, { id: "..." }, { seconds: "2147483" }])("accepts %j", (over) => {
    expect(only(over).errors).toEqual({});
  });

  it("names the second gate with the same id, and an empty setup command", () => {
    const [step, first, second] = [newRow(), newRow({ id: "t", cmd: "a" }), newRow({ id: "t", cmd: "b" })];
    expect(formErrors({ setup: [step], gates: [first, second] })).toEqual({ [errorKey(step, "cmd")]: "Write a command.", [errorKey(second, "id")]: "Another gate has this id." });
  });
});
