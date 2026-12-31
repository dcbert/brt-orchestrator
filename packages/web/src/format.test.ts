import { describe, expect, it } from "vitest";
import { sentence, shownFolder } from "./format.ts";

describe("shownFolder", () => {
  it.each([
    ["/home/dev/solar", "~/solar"],
    ["/Users/ann/work/app", "~/work/app"],
    ["/root", "~"],
    ["C:\\Users\\ann\\work\\app", "~\\work\\app"],
    ["C:/Users/ann/work", "~/work"],
    ["D:\\Users\\ann", "~"],
    ["C:\\Program Files\\app", "C:\\Program Files\\app"],
    ["C:\\Usersx\\ann", "C:\\Usersx\\ann"],
    ["/srv/app", "/srv/app"],
    ["/homework/a", "/homework/a"],
    ["solar", "solar"],
  ])("%s -> %s", (path, shown) => {
    expect(shownFolder(path)).toBe(shown);
  });
});

describe("sentence", () => {
  it("starts a reason of the server with a capital letter, and keeps the name of a machine as it is", () => {
    expect(sentence("the repo solar is at its limit of 2 runs")).toBe("The repo solar is at its limit of 2 runs");
    expect(sentence("atlas is at its limit of 3 slots (set by a person; the runner offers 4)")).toBe("atlas is at its limit of 3 slots (set by a person; the runner offers 4)");
    expect(sentence("")).toBe("");
  });
});
