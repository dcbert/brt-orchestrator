// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../../App.tsx";
import { type fakeNetwork, machine, run } from "../../testing/fixtures.ts";
import { settleHistory } from "../../testing/history.ts";
import { renderWithFeed } from "../../testing/render.tsx";
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogTitle, AlertDialogTrigger } from "../../components/ui/alert-dialog.tsx";
import { Sentence } from "../../components/app/sentence.tsx";
import { Popover, PopoverContent, PopoverTrigger } from "../../components/ui/popover.tsx";
import { Composer } from "../run/Composer.tsx";
import { NewVersionNote } from "./NewVersion.tsx";
import { PageBoundary } from "./PageBoundary.tsx";
import "../../testing/dom-setup.ts";

beforeEach(async () => {
  vi.stubGlobal("fetch", async () => new Response("[]", { status: 200 }));
  window.location.hash = "#/board";
  await settleHistory();
});
afterEach(() => {
  cleanup();
  document.head.querySelector('meta[name="brt-build"]')?.remove();
  vi.unstubAllGlobals();
  sessionStorage.clear();
  vi.restoreAllMocks();
});

const said = () => screen.getByTestId("announcer").textContent;
type Socket = ReturnType<typeof fakeNetwork>["sockets"][number];

describe("the focus on a new page", () => {
  const open = async (hash: string) => {
    await act(async () => {
      window.location.hash = hash;
      await settleHistory();
    });
  };

  it("goes to the title when the control that had it is gone, and only then", async () => {
    renderWithFeed(<App />, { machines: [machine()], runs: [run({ id: "a", prompt: "Fix it" })] });
    expect(document.activeElement).toBe(document.body);
    await open("#/runs/a");
    expect(document.activeElement?.tagName).toBe("H1");
    expect(document.activeElement?.textContent).toBe("Fix it");
    const link = screen.getByRole("link", { name: /^Fleet/ });
    link.focus();
    await open("#/fleet");
    expect(document.activeElement).toBe(link);
  });
});

it("announces in a region that was there before", () => {
  const { socket } = renderWithFeed(<App />, { machines: [machine()], runs: [run({ id: "a", prompt: "Fix it" })] });
  expect(said()).toBe("");
  act(() => socket.receive({ type: "run", run: run({ id: "a", prompt: "Fix it", state: "to_evaluate" }) }));
  expect(said()).toBe("Another run needs you: answer ready, Fix it.");
});

describe("a page that is older than the server", () => {
  const setup = (reload: () => void, ui = <textarea aria-label="Message" />) => {
    const meta = document.createElement("meta");
    meta.name = "brt-build";
    meta.content = "one";
    document.head.append(meta);
    return renderWithFeed(
      <>
        <NewVersionNote reload={reload} />
        {ui}
      </>,
      { machines: [machine()] },
    );
  };
  const reconnect = (socket: Socket, web_build?: string) => act(() => socket.receive({ type: "ready", ...(web_build === undefined ? {} : { web_build }) }));

  it("offers the reload, and does nothing by itself", () => {
    const reload = vi.fn();
    const { socket } = setup(reload);
    for (const build of [undefined, "one"]) {
      reconnect(socket, build);
      expect(screen.getByTestId("new-version").textContent).toBe("");
    }
    reconnect(socket, "two");
    expect(screen.getByTestId("new-version").textContent).toContain("BRT changed.");
    expect(reload).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    expect(reload).toHaveBeenCalledOnce();
  });

  it("says when a reload did not help", () => {
    const first = setup(vi.fn());
    reconnect(first.socket, "two");
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    cleanup();
    const { socket } = setup(vi.fn());
    reconnect(socket, "two");
    expect(screen.getByTestId("new-version").textContent).toContain("The reload did not help");
    reconnect(socket, "three");
    expect(screen.getByTestId("new-version").textContent).toContain("BRT changed.");
  });

  it("asks first when the person typed something that a reload would lose", () => {
    const reload = vi.fn();
    const { socket } = setup(reload);
    reconnect(socket, "two");
    const field = screen.getByLabelText<HTMLTextAreaElement>("Message");
    fireEvent.input(field, { target: { value: "half a \"thought\"" } });
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    fireEvent.click(screen.getByRole("button", { name: "Back to my text" }));
    expect(reload).not.toHaveBeenCalled();
    expect(field.value).toBe('half a "thought"');

  });

  const type = (value: string) => fireEvent.input(screen.getByLabelText("Message"), { target: { value } });
  const pressReload = () => fireEvent.click(screen.getByRole("button", { name: "Reload" }));

  it("does not ask for a text that the draft of this run holds, and asks for one that is only a part of it", async () => {
    window.location.hash = "#/runs/a";
    await settleHistory();
    const reload = vi.fn();
    const { socket } = setup(reload);
    reconnect(socket, "two");
    type("no");
    sessionStorage.setItem("brt.decision-draft.a", JSON.stringify({ text: "not now" }));
    sessionStorage.setItem("brt.decision-draft.b", JSON.stringify({ text: "no" }));
    pressReload();
    expect(reload).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Back to my text" }));
    sessionStorage.setItem("brt.decision-draft.a", JSON.stringify({ text: "", path: { changes: { x: { text: "no" } } } }));
    pressReload();
    expect(reload).toHaveBeenCalledOnce();
  });

  const ask = () => screen.queryByText("Reload and lose what you typed?");
  // A field of a component that goes away, with its text, when a button is pressed.
  const Small = () => {
    const [shown, setShown] = useState(true);
    return shown ? (
      <div>
        <input aria-label="Message" />
        <button type="button" onClick={() => setShown(false)}>
          Cancel or save
        </button>
      </div>
    ) : null;
  };

  it("does not ask after Cancel or after a save by a normal button", () => {
    const reload = vi.fn();
    const { socket } = setup(reload, <Small />);
    reconnect(socket, "two");
    type("abc");
    fireEvent.click(screen.getByRole("button", { name: "Cancel or save" }));
    pressReload();
    expect(ask()).toBeNull();
    expect(reload).toHaveBeenCalledOnce();
  });

  it("asks for a message until the server took it, also while its field is hidden", async () => {
    let answer = 409;
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify(answer === 409 ? { error: "not now" } : run({ id: "a" })), { status: answer }));
    const reload = vi.fn();
    const Page = () => {
      const [state, setState] = useState<"to_evaluate" | "running">("to_evaluate");
      return (
        <>
          <Composer run={run({ id: "a", state })} />
          <button type="button" onClick={() => setState(state === "running" ? "to_evaluate" : "running")}>
            Toggle
          </button>
        </>
      );
    };
    const { socket } = setup(reload, <Page />);
    reconnect(socket, "two");
    fireEvent.change(screen.getByLabelText("Follow-up message"), { target: { value: "keep me" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await screen.findByText("not now");
    fireEvent.click(screen.getByRole("button", { name: "Toggle" }));
    expect(screen.queryByLabelText("Follow-up message")).toBeNull();
    pressReload();
    expect(ask()).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Back to my text" }));
    fireEvent.click(screen.getByRole("button", { name: "Toggle" }));
    answer = 202;
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(screen.getByLabelText<HTMLTextAreaElement>("Follow-up message").value).toBe(""));
    pressReload();
    expect(ask()).toBeNull();
    expect(reload).toHaveBeenCalledOnce();
  });

  it("leaves the question to the page on a page with its own guard, but not for a dialog there", async () => {
    window.location.hash = "#/settings";
    await settleHistory();
    const reload = vi.fn();
    const { socket } = setup(
      reload,
      <>
        <input aria-label="Saved" />
        <div role="dialog" aria-label="Edit">
          <input aria-label="Message" />
        </div>
      </>,
    );
    reconnect(socket, "two");
    fireEvent.input(screen.getByLabelText("Saved"), { target: { value: "saved" } });
    pressReload();
    expect(reload).toHaveBeenCalledOnce();
    type("not saved");
    pressReload();
    expect(ask()).not.toBeNull();
  });
});

describe("what opens above the page", () => {
  it("keeps a sentence in English that may be translated on the page", () => {
    const text = "This sentence of BRT explains one thing.";
    render(
      <>
        <Sentence>{text}</Sentence>
        <Popover open>
          <PopoverTrigger>popover</PopoverTrigger>
          <PopoverContent>
            <Sentence>{text}</Sentence>
          </PopoverContent>
        </Popover>
      </>,
    );
    expect(screen.getAllByText(text).map((el) => el.closest("[translate]")?.getAttribute("translate"))).toEqual(["yes", "no"]);
  });

  it("gives the focus back, leaves nothing behind and does not move the page", async () => {
    const root = document.body.appendChild(document.createElement("div"));
    root.id = "root";
    const moved: Node[] = [];
    const watch = new MutationObserver((records) => moved.push(...records.flatMap((r) => [...r.removedNodes]).filter((node) => node === root)));
    watch.observe(document.body, { childList: true });
    const Page = () => (
      <>
        <Popover>
          <PopoverTrigger>popover</PopoverTrigger>
          <PopoverContent>inside</PopoverContent>
        </Popover>
        <AlertDialog>
          <AlertDialogTrigger>dialog</AlertDialogTrigger>
          <AlertDialogContent>
            <AlertDialogTitle>Sure?</AlertDialogTitle>
            <AlertDialogDescription>inside</AlertDialogDescription>
            <AlertDialogCancel>No</AlertDialogCancel>
          </AlertDialogContent>
        </AlertDialog>
      </>
    );
    render(<Page />, { container: root });
    for (const name of ["popover", "dialog", "popover", "dialog"]) {
      const opener = screen.getByRole("button", { name });
      opener.focus();
      fireEvent.click(opener);
      fireEvent.keyDown(await screen.findByText("inside"), { key: "Escape" });
      await waitFor(() => expect(document.activeElement).toBe(opener));
      expect(screen.queryByText("inside")).toBeNull();
      expect(document.querySelectorAll("[data-radix-focus-guard]")).toHaveLength(0);
    }
    expect(moved).toEqual([]);
    watch.disconnect();
    cleanup();
    root.remove();
  });
});

it("shows an error with a reload instead of an empty page", () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const reload = vi.fn();
  const Broken = () => {
    throw new Error("no such node");
  };
  render(
    <PageBoundary reload={reload}>
      <Broken />
    </PageBoundary>,
  );
  expect(screen.getByRole("alert").textContent).toContain("no such node");
  fireEvent.click(screen.getByRole("button", { name: "Reload the page" }));
  expect(reload).toHaveBeenCalledOnce();
});

it("leaves the error when the address changes, and has a way to the Board", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const Page = () => {
    if (window.location.hash === "#/runs/bad") throw new Error("bad run");
    return <p>fine</p>;
  };
  const go = (change: () => void) =>
    act(async () => {
      change();
      await settleHistory();
    });
  await go(() => (window.location.hash = "#/runs/bad"));
  render(
    <PageBoundary>
      <Page />
    </PageBoundary>,
  );
  await go(() => (window.location.hash = "#/runs/good"));
  expect(screen.getByText("fine")).toBeTruthy();
  cleanup();
  await go(() => (window.location.hash = "#/runs/bad"));
  render(
    <PageBoundary>
      <Page />
    </PageBoundary>,
  );
  await go(() => fireEvent.click(screen.getByRole("button", { name: "Open the Board" })));
  expect(window.location.hash).toBe("#/board");
  expect(screen.getByText("fine")).toBeTruthy();
});

it("shows no credential and no long text in the message of an error", () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const token = `ghp_${"a1b2".repeat(9)}`;
  const Broken = () => {
    throw new Error(`bad value ${token} ${"word ".repeat(400)}`);
  };
  render(
    <PageBoundary>
      <Broken />
    </PageBoundary>,
  );
  const shown = screen.getByRole("alert").querySelector(".font-mono")?.textContent ?? "";
  expect(shown).toContain("bad value [redacted]");
  expect(shown.length).toBeLessThanOrEqual(300);
});
