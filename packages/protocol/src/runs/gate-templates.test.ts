import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { GATE_TEMPLATES } from "./gate-templates.ts";
import { RepoGates } from "./pipeline.ts";

const DIR = new URL("./gate-templates/", import.meta.url);

describe("gates.json templates", () => {
  it("lists one template per file and nothing else", () => {
    expect(readdirSync(DIR).sort()).toEqual(GATE_TEMPLATES.map((template) => `${template.name}.json`).sort());
  });

  it.each(GATE_TEMPLATES.map((template) => [template.name, template] as const))("%s has the entry of its own file, and the entry is valid", (name, template) => {
    expect(template.entry).toEqual(JSON.parse(readFileSync(new URL(`${name}.json`, DIR), "utf8")));
    expect(RepoGates.safeParse(template.entry).success).toBe(true);
  });
});
