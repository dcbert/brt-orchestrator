// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildRunGraph } from "../graph/build.ts";
import { setCalm } from "../motion.ts";
import RunScene from "./RunScene.tsx";

vi.mock("@react-three/fiber", () => ({ Canvas: ({ children }: { children: unknown }) => children }));
vi.mock("./webgl.ts", () => ({ webglAvailable: () => true }));
vi.mock("./SceneContent.tsx", () => ({ default: ({ reduced }: { reduced: boolean }) => <p>{reduced ? "still" : "moving"}</p> }));

afterEach(() => {
  cleanup();
  setCalm(false);
});

describe("movement of the run scene", () => {
  it("follows calm mode while it is open", () => {
    render(<RunScene graph={buildRunGraph([])} selectedId={null} onSelect={() => undefined} />);
    expect(screen.getByText("moving")).toBeTruthy();
    act(() => setCalm(true));
    expect(screen.getByText("still")).toBeTruthy();
    act(() => setCalm(false));
    expect(screen.getByText("moving")).toBeTruthy();
  });
});
