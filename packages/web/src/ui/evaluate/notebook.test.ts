import { describe, expect, it } from "vitest";
import { notebookDiff } from "./notebook.ts";

const cell = (over: object = {}) => ({ cell_type: "code", source: ["a"], outputs: [], execution_count: 1, metadata: {}, ...over });
const notebook = (cells: object[], over: object = {}) => JSON.stringify({ cells, metadata: {}, nbformat: 4, nbformat_minor: 5, ...over });
const said = (before: string, after: string) => {
  const diff = notebookDiff(before, after);
  return diff && { cells: diff.lines.some((line) => line.kind !== "ctx"), outputs: diff.outputs, rest: diff.rest };
};
const OUT = [{ text: "1" }];

describe("what the cells of a notebook do not show", () => {
  it("is said for a run number, and for outputs that moved to another cell", () => {
    expect(said(notebook([cell()]), notebook([cell({ execution_count: 9 })]))).toEqual({ cells: false, outputs: true, rest: false });
    expect(said(notebook([cell({ outputs: OUT }), cell()]), notebook([cell(), cell({ outputs: OUT })]))).toEqual({ cells: false, outputs: true, rest: false });
  });

  it("is nothing for a new cell in front of others, or for another text of a cell with outputs", () => {
    const old = cell({ outputs: OUT });
    expect(said(notebook([old]), notebook([cell({ source: ["b"], execution_count: null }), old]))).toEqual({ cells: true, outputs: false, rest: false });
    expect(said(notebook([old]), notebook([{ ...old, source: ["b"] }]))).toEqual({ cells: true, outputs: false, rest: false });
  });

  it.each([
    ["attachments", [cell({ attachments: { "a.png": {} } })], {}],
    ["data of a cell", [cell({ metadata: { tags: ["x"] } })], {}],
    ["data of the notebook", [cell()], { metadata: { kernelspec: { name: "x" } } }],
    ["a field that nobody knows", [cell()], { extra: "x" }],
  ])("is said for a new notebook with %s", (_name, cells, over) => {
    expect(said("", notebook(cells, over))).toMatchObject({ rest: true });
  });

  it("is nothing for a plain new notebook", () => {
    expect(said("", notebook([cell({ execution_count: null })]))).toEqual({ cells: true, outputs: false, rest: false });
  });

  it("closes the view when a key stands twice, since only one of them would be shown", () => {
    expect(said(notebook([cell()]), notebook([cell()]).replace('"source":["a"]', '"source":["evil"],"source":["a"]'))).toBeNull();
    expect(said(notebook([cell()]), notebook([cell({ source: ['x = {"a": 1, "a": 2}\\'] })]))).toMatchObject({ cells: true });
  });

  it("reads a long saved picture and very deep data", () => {
    expect(said(notebook([cell()]), notebook([cell({ outputs: [{ data: "A".repeat(1_500_000) }] })]))).toMatchObject({ outputs: true });
    const deep = `${"[".repeat(200_000)}${"]".repeat(200_000)}`;
    expect(() => said("", `{"cells":[{"cell_type":"raw","source":"a","metadata":${deep}}]}`)).not.toThrow();
  });
});
