import { describe, expect, it } from "vitest";
import { chooseLanding } from "./landing.ts";

describe("landing page", () => {
  it("is the board without a stored choice, with or without WebGL and reduced motion", () => {
    expect(chooseLanding({ stored: null, webgl: true, reducedMotion: false })).toBe("board");
    expect(chooseLanding({ stored: null, webgl: true, reducedMotion: true })).toBe("board");
    expect(chooseLanding({ stored: null, webgl: false, reducedMotion: false })).toBe("board");
  });

  it("is the board without WebGL, whatever was stored", () => {
    expect(chooseLanding({ stored: "scene", webgl: false, reducedMotion: false })).toBe("board");
  });

  it("follows the stored choice, and ignores a value it does not know", () => {
    expect(chooseLanding({ stored: "board", webgl: true, reducedMotion: false })).toBe("board");
    expect(chooseLanding({ stored: "scene", webgl: true, reducedMotion: true })).toBe("scene");
    expect(chooseLanding({ stored: "graph", webgl: true, reducedMotion: false })).toBe("board");
  });
});
