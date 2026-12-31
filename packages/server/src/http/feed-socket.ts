import type { IncomingMessage } from "node:http";
import { type WebSocketServer, type WebSocket } from "ws";
import { FeedClientFrame, type FeedServerFrame } from "@brt/protocol";
import { z } from "zod";
import type { Auth } from "../access/auth.ts";
import { wsSender, errorText } from "./http-helpers.ts";
import { serverLog } from "../log.ts";
import { type Orchestrator, type FeedClient } from "../orchestrator/orchestrator.ts";
import { isDatabaseBusy } from "../store/store.ts";

export const MAX_FEED_FRAME = 64 * 1024;
// Close code of the feed when the login it was opened with ends (logout, a new token, a disabled user).
export const FEED_LOGIN_ENDED = 4401;
const FEED_CHECKS_FAILED = 3;

function attachFeed(orchestrator: Orchestrator, ws: WebSocket, webBuild: string | undefined): void {
  const send = wsSender<FeedServerFrame>(ws);
  const client: FeedClient = { send: (frame) => void send(frame), subscriptions: new Set() };
  ws.on("error", () => {});
  ws.on("close", () => orchestrator.removeFeed(client));
  // The browser connects again after a while and then gets the whole state.
  const orClose = (what: string, act: () => void): void => {
    try {
      act();
    } catch (error) {
      orchestrator.removeFeed(client);
      serverLog("error", `${what} failed, so the feed is closed: ${errorText(error)}`);
      ws.close(1011, "internal error");
    }
  };
  orClose("the start of a feed", () => orchestrator.addFeed(client, webBuild));

  ws.on("message", (data) => {
    if (ws.readyState !== ws.OPEN) return;
    let json: unknown;
    try {
      json = JSON.parse(data.toString());
    } catch {
      return client.send({ type: "error", error: "frame is not valid JSON" });
    }
    const parsed = FeedClientFrame.safeParse(json);
    if (!parsed.success) return client.send({ type: "error", error: z.prettifyError(parsed.error) });
    const frame = parsed.data;
    if (frame.type === "subscribe") orClose("a subscription of a feed", () => orchestrator.subscribe(client, frame.run_id, frame.after));
    else client.subscriptions.delete(frame.run_id);
  });
}

// Returns the check that closes the feeds whose login ended.
export function watchFeeds(feed: WebSocketServer, orchestrator: Orchestrator, auth: Auth, webBuild: () => string | undefined): () => void {
  // The login each open feed was opened with, so the feed closes when that login ends.
  const feedLogins = new Map<WebSocket, { login: string; failed: number }>();
  feed.on("connection", (ws: WebSocket, req: IncomingMessage) => {
    const login = auth.required ? auth.loginHash(req) : null;
    if (login !== null) {
      feedLogins.set(ws, { login, failed: 0 });
      ws.on("close", () => feedLogins.delete(ws));
    }
    attachFeed(orchestrator, ws, webBuild());
  });
  const endFeed = (ws: WebSocket, code: number, reason: string): void => {
    feedLogins.delete(ws);
    ws.close(code, reason);
  };
  const checkFeedLogins = (): void => {
    let unreadable: unknown;
    // Each read of a locked database waits for the lock, and the whole server with it: one wait is enough for a turn.
    let locked = false;
    for (const [ws, feedLogin] of feedLogins) {
      try {
        if (locked) throw unreadable;
        if (auth.loginOfHash(feedLogin.login) === null) endFeed(ws, FEED_LOGIN_ENDED, "the login ended");
        else feedLogin.failed = 0;
      } catch (error) {
        unreadable = error;
        locked = isDatabaseBusy(error);
        feedLogin.failed += 1;
        // Not FEED_LOGIN_ENDED: the login may still count, and the page tries again.
        if (feedLogin.failed >= FEED_CHECKS_FAILED) endFeed(ws, 1011, "the login could not be checked");
      }
    }
    if (unreadable !== undefined) throw unreadable;
  };
  return checkFeedLogins;
}
