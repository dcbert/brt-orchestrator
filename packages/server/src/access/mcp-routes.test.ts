// The limited token reaches one path. This file takes the routes from the source of the server, so a new route is in
// it without anybody writing it down here.
import { readFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import WebSocket from "ws";
import { FEED_PATH, HUB_PATH, MCP_PATH } from "@brt/protocol";
import { repoRoot, sourceFiles } from "../../../testkit/src/sources.ts";
import { MCP_TOKEN_PATHS } from "./mcp-tokens.ts";
import { SESSION_COOKIE } from "./auth.ts";
import { createServer } from "../http/server.ts";
import { makeToken, mcpServer } from "../testing/test-support-mcp.ts";

const METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"];
const REFUSAL = "an MCP token works only on POST /mcp";

function routesOfTheSource(): { paths: string[]; resources: string[]; actions: string[] } {
  const server = sourceFiles("server").filter((path) => !path.endsWith("/main.ts")).map((path) => readFileSync(path, "utf8")).join("\n");
  const found = (pattern: RegExp) => [...new Set([...server.matchAll(pattern)].map((m) => m[1] as string))];
  const resources = found(/(?<![.\w])resource (?:===|!==) "([\w-]+)"/g);
  const actions = found(/(?<![.\w])action (?:===|!==) "([\w-]+)"/g);
  // Every other word a route compares a part of the path with.
  const words = found(/(?<![.\w])(?:id|action|collection|kind|part|sub|verb|name|parts\[\d\]) (?:===|!==) "([\w-]+)"/g);
  const documented = [...readFileSync(join(repoRoot, "docs/reference/rest-api.md"), "utf8").matchAll(/`(?:GET|POST|PUT|PATCH|DELETE) (\/[^\s`?{]+)/g)].map((m) => (m[1] as string).replaceAll(/:\w+/g, "x1"));
  const built = resources.flatMap((resource) => [
    `/api/${resource}`,
    `/api/${resource}/x1`,
    ...words.flatMap((word) => [`/api/${resource}/${word}`, `/api/${resource}/x1/${word}`]),
  ]);
  const paths = [...new Set([...documented, ...built, "/api", "/api/", "/api/a-route-of-tomorrow", "/metrics", "/", "/index.html", "/a/page", HUB_PATH, FEED_PATH, `${MCP_PATH}/`, `${MCP_PATH}/x`, "/MCP", "//mcp"])];
  return { paths: paths.filter((path) => path !== MCP_PATH), resources, actions };
}

// Not fetch: it cannot send every method with these headers.
const call = (url: string, method: string, path: string, headers: Record<string, string>): Promise<{ status: number; text: string }> =>
  new Promise((resolve, reject) => {
    const { hostname, port } = new URL(url);
    const req = request({ hostname, port, method, path, headers }, (res) => {
      let text = "";
      res.on("data", (chunk) => (text += chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, text }));
    });
    req.on("error", reject);
    req.end();
  });

const upgrade = (url: string, path: string, headers: Record<string, string>): Promise<number> =>
  new Promise((resolve, reject) => {
    const ws = new WebSocket(url.replace(/^http/, "ws") + path, { headers });
    ws.on("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
    ws.on("open", () => {
      ws.terminate();
      resolve(101);
    });
    ws.on("error", reject);
  });

describe("an MCP token outside /mcp", () => {
  it("is allowed on one path only", () => {
    expect([...MCP_TOKEN_PATHS]).toEqual(["/mcp"]);
  });

  it("is refused on every route of the server, with any method, also next to a login cookie", async () => {
    const { url, cookie } = await mcpServer();
    const { token } = await makeToken(url, cookie);
    const { paths, resources, actions } = routesOfTheSource();
    // Fewer means that this test no longer reads all routes.
    expect(resources.length).toBeGreaterThanOrEqual(15);
    expect(actions.length).toBeGreaterThanOrEqual(21);

    const accepted: string[] = [];
    for (const headers of [{ authorization: `Bearer ${token}` }, { authorization: `Bearer ${token}`, cookie }] as Record<string, string>[]) {
      for (const path of paths) {
        const answers = await Promise.all(METHODS.map((method) => call(url, method, path, headers)));
        answers.forEach(({ status, text }, i) => {
          const method = METHODS[i] as string;
          if (status !== 403 || (method !== "HEAD" && !text.includes(REFUSAL))) accepted.push(`${method} ${path}: ${status}`);
        });
      }
    }
    expect(accepted).toEqual([]);
    expect((await call(url, "GET", "/api/runs", { authorization: `bearer  ${token}` })).status).toBe(403);
  });

  // Without the fence above, no route would take it either: they know only the login cookie and their own tokens.
  it("is no login, no machine token and no metrics token", async () => {
    const { url, cookie } = await mcpServer({ runnerToken: "shared-runner-token" });
    const { token } = await makeToken(url, cookie);
    const asCookie = await Promise.all(["/api/runs", "/api/settings", "/api/mcp-tokens", "/metrics"].map((path) => call(url, "GET", path, { cookie: `${SESSION_COOKIE}=${token}` })));
    expect(asCookie.map((a) => a.status)).toEqual([401, 401, 401, 401]);
    const res = await fetch(`${url}/api/login`, { method: "POST", headers: { "content-type": "application/json", connection: "close" }, body: JSON.stringify({ token }) });
    expect(res.status).toBe(401);
    expect(await upgrade(url, HUB_PATH, { authorization: `Bearer ${token}` })).toBe(403);
    expect(await upgrade(url, FEED_PATH, { authorization: `Bearer ${token}` })).toBe(403);
    expect(await upgrade(url, FEED_PATH, { authorization: `Bearer ${token}`, cookie })).toBe(403);
    expect(await upgrade(url, FEED_PATH, { cookie: `${SESSION_COOKIE}=${token}` })).toBe(401);
    expect(await upgrade(url, HUB_PATH, {})).toBe(401);
  });

  it("is refused outside /mcp also when the server runs without login", async () => {
    const server = await createServer({ auth: { mode: "off" } });
    try {
      const headers = { authorization: `Bearer brt_mcp_0123abcd_${"a".repeat(43)}` };
      expect((await call(server.url, "GET", "/api/runs", {})).status).toBe(200);
      expect((await call(server.url, "GET", "/api/runs", headers)).status).toBe(403);
      expect((await call(server.url, "POST", MCP_PATH, headers)).status).toBe(401);
    } finally {
      await server.close();
    }
  });
});
