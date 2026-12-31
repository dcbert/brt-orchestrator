import { createReadStream, readFileSync, statSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { pipeline } from "node:stream";
import { extname, join, resolve, sep } from "node:path";
import { sendError, errorText } from "./http-helpers.ts";
import { serverLog } from "../log.ts";

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".map": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
};

// The build puts a hash of the content into the name of each file under assets/. Everything else is asked for again, so a
// reload after an upgrade always gets the new page.
const HASHED = "public, max-age=31536000, immutable";

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

// The id that the build wrote into index.html (packages/web/vite.config.ts). Read for each feed: a build can replace the
// files while the server runs.
export function webBuild(root: string): string | undefined {
  try {
    return /<meta name="brt-build" content="([^"]+)"/.exec(readFileSync(join(root, "index.html"), "utf8"))?.[1];
  } catch {
    return undefined;
  }
}

const CLIENT_LEFT: ReadonlySet<string> = new Set(["ERR_STREAM_PREMATURE_CLOSE", "ECONNRESET", "EPIPE"]);

export function serveStatic(root: string, pathname: string, res: ServerResponse): void {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return sendError(res, 400, "bad path");
  }
  let file = resolve(join(root, decoded));
  if (file !== root && !file.startsWith(root + sep)) return sendError(res, 404, "not found");
  if (!isFile(file)) {
    if (extname(file) !== "") return sendError(res, 404, "not found");
    file = join(root, "index.html");
    if (!isFile(file)) return sendError(res, 404, "not found");
  }
  res.writeHead(200, { "content-type": CONTENT_TYPES[extname(file)] ?? "application/octet-stream", "cache-control": file.startsWith(join(root, "assets") + sep) ? HASHED : "no-cache" });
  // pipeline also closes the file when the client leaves early.
  pipeline(createReadStream(file), res, (error) => {
    if (error != null && !CLIENT_LEFT.has(error.code ?? "")) serverLog("error", `a web file could not be read: ${errorText(error)}`);
  });
}
