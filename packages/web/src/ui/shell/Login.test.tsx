// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { SessionInfo } from "@brt/protocol";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { fetchMachines } from "../../api.ts";
import { feedMayReconnect } from "../../auth.ts";
import { FeedProvider } from "../../feed/react.tsx";
import { createFeedStore } from "../../feed/store.ts";
import { fakeNetwork } from "../../testing/fixtures.ts";
import { rememberTitle } from "../../ticket-title.ts";
import { AuthGate, LOGGED_OUT, SESSION_ENDED } from "./Login.tsx";
import { TooltipProvider } from "../../components/ui/tooltip.tsx";
import { TopBar } from "./TopBar.tsx";
import { forgetRunFilter } from "../shared/useRunFilter.ts";

type Answer = { status: number; body?: unknown; headers?: Record<string, string> } | "network";
let session: SessionInfo = { required: true, authenticated: false };
let loginAnswer: Answer = { status: 204 };
let otherAnswer: Answer = { status: 200, body: [] };
let calls: { url: string; method: string; body: string | undefined }[] = [];

const respond = (a: Answer) => {
  if (a === "network") throw new TypeError("Failed to fetch");
  return new Response(a.body === undefined ? null : JSON.stringify(a.body), { status: a.status, ...(a.headers ? { headers: a.headers } : {}) });
};

beforeEach(() => {
  session = { required: true, authenticated: false };
  loginAnswer = { status: 204 };
  otherAnswer = { status: 200, body: [] };
  calls = [];
  localStorage.clear();
  sessionStorage.clear();
  forgetRunFilter();
  window.location.hash = "#/";
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    calls.push({ url, method: init.method ?? "GET", body: typeof init.body === "string" ? init.body : undefined });
    if (url === "/api/session") return respond({ status: 200, body: session });
    if (url === "/api/login") {
      const answer = loginAnswer;
      if (answer !== "network" && answer.status === 204) session = { ...session, authenticated: true };
      return respond(answer);
    }
    if (url === "/api/logout") {
      session = { ...session, authenticated: false };
      return respond({ status: 204 });
    }
    return respond(otherAnswer);
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function setup() {
  const net = fakeNetwork();
  const store = createFeedStore({ url: "ws://x/api/feed", ...net, beforeReconnect: feedMayReconnect });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <FeedProvider store={store}>
        <AuthGate store={store}>
          <TooltipProvider>
            <TopBar route={{ page: "board" }} current="board" />
          </TooltipProvider>
          <p>the app</p>
        </AuthGate>
      </FeedProvider>
    </QueryClientProvider>,
  );
  return { net, store };
}

const openAccount = () => fireEvent.click(screen.getByRole("button", { name: /^Account/ }));
const tokenField = () => screen.getByLabelText("Access token") as HTMLInputElement;

async function submit(token: string) {
  const field = await screen.findByLabelText("Access token");
  fireEvent.change(field, { target: { value: token } });
  fireEvent.click(screen.getByRole("button", { name: "Log in" }));
}

// Replaces each text by <font>, as the translator of a browser does, with the words it read a moment before.
function translatePage(delay: number): () => void {
  const todo = () => {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const found: { text: Text; words: string }[] = [];
    while (walker.nextNode()) {
      const text = walker.currentNode as Text;
      if (text.data.trim() !== "" && text.parentElement?.closest("font") === null && text.parentElement.closest("[translate]")?.getAttribute("translate") !== "no") found.push({ text, words: text.data });
    }
    setTimeout(() => {
      for (const { text, words } of found) {
        if (text.parentNode === null) continue;
        const font = document.createElement("font");
        font.textContent = `«${words}»`;
        text.replaceWith(font);
      }
    }, delay);
  };
  const observer = new MutationObserver(todo);
  observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  todo();
  return () => observer.disconnect();
}

describe("login gate", () => {
  it.each([0, 20])("works on a page that the browser translates after %i ms, with a refused token first", async (delay) => {
    onTestFinished(translatePage(delay));
    const errors = vi.spyOn(console, "error");
    setup();
    const enter = async (token: string) => {
      await waitFor(() => expect(document.getElementById("access-token")).not.toBeNull());
      fireEvent.change(document.getElementById("access-token") as HTMLInputElement, { target: { value: token } });
      await waitFor(() => expect(document.querySelector("form button[type=submit] font")).not.toBeNull());
      fireEvent.submit(document.querySelector("form") as HTMLFormElement);
    };
    await enter("");
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("«Enter the access token.»"));
    loginAnswer = { status: 401 };
    await enter("wrong");
    await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/^«(?!Enter).*»$/));
    loginAnswer = { status: 204 };
    session = { required: true, authenticated: true };
    await enter("right");
    await waitFor(() => expect(document.body.textContent).toContain("the app"));
    expect(document.getElementById("access-token")).toBeNull();
    expect(errors).not.toHaveBeenCalled();
  });

  it("opens the app without a login page when the server does not ask for one, and shows no account menu", async () => {
    session = { required: false, authenticated: false };
    const { net } = setup();
    expect(await screen.findByText("the app")).toBeTruthy();
    await waitFor(() => expect(net.sockets).toHaveLength(1));
    expect(screen.queryByRole("button", { name: /^Account/ })).toBeNull();
    expect(screen.queryByRole("button", { name: "Log out" })).toBeNull();
  });

  it("opens the app at once when the cookie is still valid", async () => {
    session = { required: true, authenticated: true };
    const { net } = setup();
    expect(await screen.findByText("the app")).toBeTruthy();
    await waitFor(() => expect(net.sockets).toHaveLength(1));
    openAccount();
    expect(screen.getByRole("button", { name: "Log out" })).toBeTruthy();
  });

  it("asks for the token, tells where it comes from, and does not open the feed before the login", async () => {
    const { net } = setup();
    const field = await screen.findByLabelText("Access token");
    expect(field.getAttribute("type")).toBe("password");
    expect(field.getAttribute("autocomplete")).toBe("current-password");
    expect(screen.getByText(/Your own token, or the shared one that the server printed at its first start\. For a new shared token/)).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Docker", selected: true })).toBeTruthy();
    expect(screen.getByText("docker compose exec orchestrator node packages/server/src/main.ts ui-token")).toBeTruthy();
    expect(screen.queryByText("node packages/server/src/main.ts ui-token")).toBeNull();
    expect(screen.queryByText("the app")).toBeNull();
    expect(net.sockets).toHaveLength(0);
  });

  it("shows the command of an install without Docker when that is picked", async () => {
    setup();
    await screen.findByLabelText("Access token");
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Node" }), { button: 0 });
    expect(screen.getByText("node packages/server/src/main.ts ui-token")).toBeTruthy();
    expect(screen.queryByText("docker compose exec orchestrator node packages/server/src/main.ts ui-token")).toBeNull();
    expect(calls.some((c) => c.url === "/api/login")).toBe(false);
  });

  it("logs in, opens the feed, and keeps the token nowhere in the page", async () => {
    const { net } = setup();
    await submit("  the-secret-token\n");
    expect(await screen.findByText("the app")).toBeTruthy();
    await waitFor(() => expect(net.sockets).toHaveLength(1));
    const sent = calls.find((c) => c.url === "/api/login");
    expect(sent?.method).toBe("POST");
    expect(JSON.parse(sent?.body ?? "{}")).toEqual({ token: "the-secret-token" });
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
    expect(document.body.innerHTML).not.toContain("the-secret-token");
  });

  it("says a wrong token is not valid and clears the field", async () => {
    loginAnswer = { status: 401, body: { error: "invalid token" } };
    const { net } = setup();
    await submit("wrong");
    expect((await screen.findByRole("alert")).textContent).toBe("This token is not valid.");
    expect(tokenField().value).toBe("");
    expect(localStorage.length).toBe(0);
    expect(sessionStorage.length).toBe(0);
    expect(net.sockets).toHaveLength(0);
  });

  it("says to wait after too many tries, with the wait from Retry-After when the server sends it", async () => {
    loginAnswer = { status: 429, body: { error: "too many tries" }, headers: { "Retry-After": "30" } };
    setup();
    await submit("wrong");
    expect((await screen.findByRole("alert")).textContent).toBe("Too many tries. Wait 30 seconds and try again.");
    loginAnswer = { status: 429 };
    await submit("wrong");
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("Too many tries. Wait and try again."));
  });

  it("says when the server cannot be reached", async () => {
    loginAnswer = "network";
    setup();
    await submit("abc");
    expect((await screen.findByRole("alert")).textContent).toMatch(/^Cannot reach the server/);
  });

  it("goes back to the login page when an API call answers 401 later, and stops the feed", async () => {
    session = { required: true, authenticated: true };
    const { net } = setup();
    await screen.findByText("the app");
    await waitFor(() => expect(net.sockets).toHaveLength(1));
    otherAnswer = { status: 401, body: { error: "login required" } };
    await act(async () => {
      await fetchMachines().catch(() => undefined);
    });
    expect(await screen.findByText(SESSION_ENDED)).toBeTruthy();
    expect(net.sockets[0]?.closed).toBe(true);
    net.runTimers();
    expect(net.sockets).toHaveLength(1);
  });

  it("goes back to the login page when the feed closes because the login ended, without trying again", async () => {
    session = { required: true, authenticated: true };
    const { net } = setup();
    await screen.findByText("the app");
    await waitFor(() => expect(net.sockets).toHaveLength(1));
    act(() => net.sockets[0]?.open());
    session = { required: true, authenticated: false };
    act(() => net.sockets[0]?.drop());
    expect(await screen.findByText(SESSION_ENDED)).toBeTruthy();
    expect(net.timers).toEqual([]);
    expect(net.sockets).toHaveLength(1);

    await submit("good");
    expect(await screen.findByText("the app")).toBeTruthy();
    await waitFor(() => expect(net.sockets).toHaveLength(2));
  });

  it("shows who is logged in, by name and id, after a login and when another tab logs in as somebody else", async () => {
    const { net } = setup();
    session = { required: true, authenticated: false, user: { id: "ana", name: "Ana Rossi" } };
    await submit("brt_user_x");
    await screen.findByText("the app");
    openAccount();
    expect(await screen.findByText("Ana Rossi (ana)")).toBeTruthy();
    await waitFor(() => expect(net.sockets).toHaveLength(1));
    session = { required: true, authenticated: true, user: { id: "ben", name: "Ben" } };
    await act(async () => void (await feedMayReconnect()));
    expect(screen.getByText("Ben (ben)")).toBeTruthy();
    session = { required: true, authenticated: true };
    await act(async () => void (await feedMayReconnect()));
    expect(screen.queryByText(/Logged in as/)).toBeNull();
  });

  it("logs out from the account menu and shows the login page", async () => {
    session = { required: true, authenticated: true };
    const { net, store } = setup();
    await screen.findByText("the app");
    await waitFor(() => expect(net.sockets).toHaveLength(1));
    sessionStorage.setItem("brt.decision-draft.r1", JSON.stringify({ text: "private words" }));
    sessionStorage.setItem("other", "stays");
    localStorage.setItem("brt.newRun.repo", "solar");
    rememberTitle("r1", "A private title");
    localStorage.setItem("brt.newrun.kind", "prompt");
    openAccount();
    fireEvent.click(screen.getByRole("button", { name: "Log out" }));
    expect(await screen.findByText(LOGGED_OUT)).toBeTruthy();
    expect(sessionStorage.getItem("brt.decision-draft.r1")).toBeNull();
    expect(sessionStorage.getItem("other")).toBe("stays");
    expect(localStorage.getItem("brt.newRun.repo")).toBeNull();
    expect(localStorage.getItem("brt.ticketTitles")).toBeNull();
    expect(localStorage.getItem("brt.newrun.kind")).toBe("prompt");
    expect(calls.some((c) => c.url === "/api/logout" && c.method === "POST")).toBe(true);
    expect(net.sockets[0]?.closed).toBe(true);
    expect(store.getState().runs).toEqual({});
    expect(tokenField()).toBeTruthy();
  });
});
