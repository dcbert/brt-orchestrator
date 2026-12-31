// @vitest-environment jsdom
import { act, render, renderHook, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Dialog } from "./Dialog.tsx";
import { copyText, useCopied } from "./use-copied.ts";

const writeText = vi.fn<(text: string) => Promise<void>>();

beforeEach(() => {
  vi.useFakeTimers();
  writeText.mockReset().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { clipboard: { writeText } });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("says that it copied for 1.6 s after the last copy", async () => {
  const { result } = renderHook(() => useCopied());
  expect(result.current[0]).toBe(false);
  await act(() => result.current[1]("a"));
  expect(writeText).toHaveBeenCalledWith("a");
  act(() => void vi.advanceTimersByTime(1000));
  await act(() => result.current[1]("b"));
  act(() => void vi.advanceTimersByTime(1000));
  expect(result.current[0]).toBe(true);
  act(() => void vi.advanceTimersByTime(600));
  expect(result.current[0]).toBe(false);
});

it("does not say so when the browser refused", async () => {
  const { result } = renderHook(() => useCopied());
  await act(() => result.current[1]("a"));
  writeText.mockRejectedValue(new Error("denied"));
  await act(() => result.current[1]("b"));
  expect(result.current[0]).toBe(false);
});

it("leaves no timer behind when the page is left", async () => {
  const { result, unmount } = renderHook(() => useCopied());
  await act(() => result.current[1]("a"));
  expect(vi.getTimerCount()).toBe(1);
  unmount();
  expect(vi.getTimerCount()).toBe(0);
});

it("copies from a hidden field where the page has no clipboard, and gives the focus back", async () => {
  vi.stubGlobal("navigator", {});
  const button = document.body.appendChild(document.createElement("button"));
  button.focus();
  let selected = "";
  const execCommand = vi.fn(() => {
    selected = (document.activeElement as HTMLTextAreaElement).value;
    return true;
  });
  Object.defineProperty(document, "execCommand", { value: execCommand, configurable: true });
  const { result } = renderHook(() => useCopied());
  await act(() => result.current[1]("the text"));
  expect(execCommand).toHaveBeenCalledWith("copy");
  expect(selected).toBe("the text");
  expect(result.current[0]).toBe(true);
  expect(document.querySelector("textarea")).toBeNull();
  expect(document.activeElement).toBe(button);
  execCommand.mockReturnValue(false);
  await act(() => result.current[1]("other"));
  expect(result.current[0]).toBe(false);
  Reflect.deleteProperty(document, "execCommand");
  button.remove();
});

it("copies inside an open dialog that has the focus itself, and leaves the focus there", async () => {
  vi.stubGlobal("navigator", {});
  render(
    <Dialog title="Text" onClose={() => {}}>
      <button type="button">Copy</button>
    </Dialog>,
  );
  const dialog = screen.getByRole("dialog");
  act(() => dialog.focus());
  expect(document.activeElement).toBe(dialog);
  let selected: string | undefined;
  Object.defineProperty(document, "execCommand", {
    value: () => {
      selected = (document.activeElement as HTMLTextAreaElement).value;
      return true;
    },
    configurable: true,
  });
  await act(async () => expect(await copyText("the text")).toBe(true));
  expect(selected).toBe("the text");
  expect(document.activeElement).toBe(dialog);
  expect(document.querySelector("textarea")).toBeNull();
  Reflect.deleteProperty(document, "execCommand");
});
