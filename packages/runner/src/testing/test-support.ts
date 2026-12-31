import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import { HUB_PATH, MEMORY, PROTOCOL_VERSION, decodeRunnerFrame, type Command, type EventEnvelope, type RunnerFrame, type ServerFrame } from "@brt/protocol";
import { repoRoot } from "@brt/testkit/sources";

export const TOKEN = "test-token";

export function must<T>(value: T | undefined | null): T {
  if (value === undefined || value === null) throw new Error("missing value");
  return value;
}

// Below the test limit in vitest.config.ts, so that the error still names the wait; a busy CI machine can stall for 10 s.
export async function waitFor(check: () => boolean, timeoutMs = 15_000, what = String(check)): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > until) throw new Error(`timed out waiting ${timeoutMs} ms for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

// A tiny hub that speaks the protocol frames and stores events like the server: one per (run, seq).
export class FakeHub {
  server: WebSocketServer;
  sockets: WebSocket[] = [];
  private greeted = new Set<WebSocket>();
  frames: RunnerFrame[] = [];
  stored = new Map<string, Map<number, EventEnvelope>>();
  // Seqs per run as they arrived on each connection.
  arrivals: number[][] = [];
  results = new Map<string, Extract<RunnerFrame, { type: "command.result" }>[]>();
  ack = true;
  welcome = true;
  // What the welcome says. null: an older server, whose welcome has no such field.
  capabilities: string[] | null = [MEMORY];

  constructor(port = 0) {
    this.server = new WebSocketServer({
      port,
      path: HUB_PATH,
      verifyClient: (info: { req: { headers: Record<string, string | string[] | undefined> } }) =>
        info.req.headers.authorization === `Bearer ${TOKEN}`,
    });
    this.server.on("connection", (socket) => {
      this.sockets.push(socket);
      const arrivals: number[] = [];
      this.arrivals.push(arrivals);
      socket.on("message", (data) => {
        const decoded = decodeRunnerFrame(data.toString());
        if (!decoded.ok) throw new Error(decoded.error);
        const frame = decoded.frame;
        this.frames.push(frame);
        if (frame.type === "hello") {
          this.greeted.add(socket);
          if (this.welcome) socket.send(JSON.stringify({ type: "welcome", protocol: PROTOCOL_VERSION, server_time: new Date().toISOString(), ...(this.capabilities ? { capabilities: this.capabilities } : {}) }));
        } else if (frame.type === "events") {
          for (const envelope of frame.events) {
            arrivals.push(envelope.seq);
            const run = this.stored.get(envelope.run_id) ?? new Map<number, EventEnvelope>();
            this.stored.set(envelope.run_id, run);
            if (!run.has(envelope.seq)) run.set(envelope.seq, envelope);
            if (this.ack) socket.send(JSON.stringify({ type: "ack", run_id: envelope.run_id, seq: envelope.seq }));
          }
        } else if (frame.type === "command.result") {
          const list = this.results.get(frame.command_id) ?? [];
          list.push(frame);
          this.results.set(frame.command_id, list);
        }
      });
    });
  }

  get url(): string {
    return `ws://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  get open(): WebSocket | undefined {
    return this.sockets.filter((s) => s.readyState === s.OPEN).at(-1);
  }

  // Like the server: nothing goes out on a connection before its own hello, because the runner drops it.
  private async ready(): Promise<WebSocket> {
    const ready = () => (this.open !== undefined && this.greeted.has(this.open) ? this.open : undefined);
    await waitFor(() => ready() !== undefined, undefined, "a connection with a hello");
    return must(ready());
  }

  events(runId: string): EventEnvelope[] {
    return [...(this.stored.get(runId)?.values() ?? [])].sort((a, b) => a.seq - b.seq);
  }

  types(runId: string): string[] {
    return this.events(runId).map((e) => e.event.type);
  }

  async command(commandId: string, command: Command): Promise<Extract<RunnerFrame, { type: "command.result" }>> {
    const before = this.results.get(commandId)?.length ?? 0;
    (await this.ready()).send(JSON.stringify({ type: "command", command_id: commandId, command }));
    await waitFor(() => (this.results.get(commandId)?.length ?? 0) > before, undefined, `the result of command ${commandId} (${command.type})`);
    return must(this.results.get(commandId)?.at(-1));
  }

  // Sends a frame that is not a command and waits for the first runner frame of `type` that `match` accepts.
  async ask<T extends RunnerFrame["type"]>(frame: ServerFrame, type: T, match: (f: Extract<RunnerFrame, { type: T }>) => boolean): Promise<Extract<RunnerFrame, { type: T }>> {
    (await this.ready()).send(JSON.stringify(frame));
    const found = () => this.frames.find((f): f is Extract<RunnerFrame, { type: T }> => f.type === type && match(f as Extract<RunnerFrame, { type: T }>));
    await waitFor(() => found() !== undefined);
    return must(found());
  }

  close(): Promise<void> {
    for (const socket of this.sockets) socket.terminate();
    return new Promise((resolve) => this.server.close(() => resolve()));
  }
}

// git for test fixtures: a fixed identity and none of the user's global config.
export function gitT(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" },
  }).trim();
}

// Every file below dir whose content holds text.
export function filesHolding(dir: string, text: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return filesHolding(path, text);
    return entry.isFile() && readFileSync(path).includes(text) ? [path] : [];
  });
}

export function hasGitHttpBackend(): boolean {
  try {
    return existsSync(join(execFileSync("git", ["--exec-path"], { encoding: "utf8" }).trim(), "git-http-backend"));
  } catch {
    return false;
  }
}

export interface GitHttpServer {
  // 127.0.0.1:<port>
  host: string;
  // "<url> <user>:<password>" of each request that carried a login.
  seen: string[];
  close(): Promise<void>;
}

/**
 * A forge over http with Basic auth. A request without a login gets 401, one with another login than `accept`
 * gets 401 again. With `accept` and `project_root` the bare repos below it are served through git http-backend
 * (fetch and push); without `project_root` the answer is 404.
 */
export async function startGitHttp(options: { accept?: string; project_root?: string } = {}): Promise<GitHttpServer> {
  const seen: string[] = [];
  const server = createServer((req, res) => {
    const auth = req.headers.authorization;
    const login = auth === undefined ? null : Buffer.from(auth.replace(/^Basic /, ""), "base64").toString();
    if (login !== null) seen.push(`${req.url} ${login}`);
    if (login === null || (options.accept !== undefined && login !== options.accept)) {
      req.resume();
      res.writeHead(401, { "WWW-Authenticate": 'Basic realm="forge"' }).end();
      return;
    }
    if (options.accept === undefined || options.project_root === undefined) {
      req.resume();
      res.writeHead(404).end();
      return;
    }
    const [path = "", query = ""] = (req.url ?? "").split("?");
    const cgi = spawn("git", ["http-backend"], {
      env: {
        PATH: process.env.PATH,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_PROJECT_ROOT: options.project_root,
        GIT_HTTP_EXPORT_ALL: "1",
        PATH_INFO: path,
        QUERY_STRING: query,
        REQUEST_METHOD: req.method,
        CONTENT_TYPE: req.headers["content-type"] ?? "",
        HTTP_CONTENT_ENCODING: String(req.headers["content-encoding"] ?? ""),
        REMOTE_USER: "tester",
      },
    });
    req.pipe(cgi.stdin);
    const chunks: Buffer[] = [];
    cgi.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
    cgi.on("close", () => {
      const out = Buffer.concat(chunks);
      const split = out.indexOf("\r\n\r\n");
      const headers: Record<string, string> = {};
      let status = 200;
      for (const line of out.subarray(0, Math.max(split, 0)).toString().split("\r\n")) {
        const colon = line.indexOf(":");
        if (colon <= 0) continue;
        if (line.slice(0, colon).toLowerCase() === "status") status = parseInt(line.slice(colon + 1), 10);
        else headers[line.slice(0, colon)] = line.slice(colon + 1).trim();
      }
      res.writeHead(split < 0 ? 500 : status, headers).end(split < 0 ? "" : out.subarray(split + 4));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    host: `127.0.0.1:${(server.address() as AddressInfo).port}`,
    seen,
    close: () => new Promise<void>((resolve) => void server.close(() => resolve())),
  };
}

export interface GitFixture {
  // Bare repo that plays the forge remote.
  origin: string;
  // The user's checkout the runner clones from; its origin is `origin`.
  source: string;
  base_sha: string;
}

// root/up.git with one commit of `files` on main, and root/<name> cloned from it.
export function makeRepo(root: string, files: Record<string, string>, name = "solar"): GitFixture {
  const seed = join(root, `${name}-seed`);
  mkdirSync(seed, { recursive: true });
  gitT(seed, "init", "-q", "-b", "main");
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(seed, path, ".."), { recursive: true });
    writeFileSync(join(seed, path), text);
  }
  gitT(seed, "add", ".");
  gitT(seed, "commit", "-q", "-m", "first");
  const origin = join(root, `${name}-up.git`);
  gitT(root, "clone", "-q", "--bare", seed, origin);
  const source = join(root, name);
  gitT(root, "clone", "-q", origin, source);
  return { origin, source, base_sha: gitT(seed, "rev-parse", "HEAD") };
}

// Lets the runner commit in a clone without the user's global git config.
export function allowCommits(clone: string): void {
  gitT(clone, "config", "user.name", "brt test");
  gitT(clone, "config", "user.email", "brt@example.invalid");
  gitT(clone, "config", "commit.gpgsign", "false");
}

/**
 * A fake gh: records each call (arguments joined by a unit separator, one call per line) in dir/calls and
 * answers from files in dir: issue.json, pr-url (an open PR of the repo itself exists), pr-list.json (the raw
 * answer of gh pr list), pr-status.json (the raw answer of gh pr list --state all, read by prStatus),
 * pull-facts.json (gh pr view after its --jq filter, fails without it), fail-auth / fail-issue / fail-pr / fail-edit / fail-pr-status / fail-comment (exit 1 with that text). gh pr edit copies
 * its body file to dir/edited-body, gh issue comment to dir/comment-body. Each call writes its GH_CONFIG_DIR (or "unset") to dir/gh-config-dir and adds "<command> <subcommand> <GH_HOST>" to dir/gh-hosts.
 * Per project (owner_name for owner/name): pr create also writes dir/pr-url.<owner_name>, which gh pr list of that
 * project answers; dir/pr-url is used only for the project in its URL. fail-pr.<owner_name> and
 * fail-edit.<owner_name> fail the calls of one project only, and pr edit also copies the body to
 * dir/edited-body.<owner_name>. gh pr list --state all answers dir/pr-now.<owner_name>, else the created one as open.
 */
export class GhStub {
  readonly dir: string;
  readonly bin: string;

  constructor(dir: string) {
    this.dir = dir;
    this.bin = join(dir, "gh");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      this.bin,
      `#!/usr/bin/env bash
d="$(dirname "$0")"
( IFS=$'\x1f'; printf '%s\n' "$*" ) >>"$d/calls"
printf '%s\n' "\${GH_CONFIG_DIR-unset}" >"$d/gh-config-dir"
printf '%s %s %s\n' "$1" "$2" "\${GH_HOST-unset}" >>"$d/gh-hosts"
for a in "$@"; do
  case "$a" in --head=*) head="$a" ;; --repo=*) repo="\${a#--repo=}" ;; https://*/pull/*) repo="\${a#https://*/}"; repo="\${repo%/pull/*}" ;; esac
done
key="$(printf '%s' "$repo" | tr / _)"
# Exits 2 on a flag the real command does not take here: only "<flags>" "$@".
only() { allowed="$1"; shift 3; for a in "$@"; do [[ "$a" == "--" ]] && break; [[ " $allowed " == *" \${a%%=*} "* ]] || { echo "unknown flag: $a" >&2; exit 2; }; done; }
case "$1 $2" in
  "auth status")
    if [[ "$3" == "--help" ]]; then
      if [[ -f "$d/fail-help" ]]; then echo "unknown flag: --help" >&2; exit 1; fi
      echo "  -h, --hostname string   Check only a specific hostname's auth status"
      [[ -f "$d/old-gh" ]] || echo "  -a, --active            Display the active account only"
      exit 0
    fi
    if [[ -f "$d/old-gh" ]]; then only "--hostname" "$@"; else only "--hostname --active" "$@"; fi
    if [[ -f "$d/fail-auth" ]]; then cat "$d/fail-auth" >&2; exit 1; fi
    if [[ -f "$d/fail-auth-inactive" && " $* " != *" --active "* ]]; then cat "$d/fail-auth-inactive" >&2; exit 1; fi
    echo "Logged in to \${GH_HOST-unset}" ;;
  "issue view")
    if [[ -f "$d/fail-issue" ]]; then cat "$d/fail-issue" >&2; exit 1; fi
    cat "$d/issue.json" ;;
  "issue comment")
    if [[ -f "$d/fail-comment" ]]; then cat "$d/fail-comment" >&2; exit 1; fi
    for a in "$@"; do [[ "$a" == --body-file=* ]] && cp "\${a#--body-file=}" "$d/comment-body"; done; true ;;
  "pr list")
    if [[ " $* " == *" --state=all "* ]]; then
      if [[ -f "$d/fail-checks" && "$*" == *statusCheckRollup* && "$*" != *mergeStateStatus* ]]; then cat "$d/fail-checks" >&2; exit 1; fi
      if [[ -f "$d/fail-pr-status" ]]; then cat "$d/fail-pr-status" >&2; exit 1; fi
      if [[ -f "$d/pr-status.json" ]]; then cat "$d/pr-status.json"
      elif [[ -f "$d/pr-now.$key" ]]; then cat "$d/pr-now.$key"
      elif [[ -f "$d/pr-url.$key" ]]; then
        if [[ -f "$d/draft.$key" ]]; then draft=true; else draft=false; fi
        printf '[{"number":7,"url":"%s","state":"OPEN","isDraft":%s,"headRefName":"%s","headRefOid":"%040d","headRepositoryOwner":{"login":"%s"},"isCrossRepository":false,"baseRefName":"main","mergeable":"MERGEABLE","mergeStateStatus":"CLEAN","reviewDecision":"","mergeCommit":null,"autoMergeRequest":null,"statusCheckRollup":[]}]\n' "$(cat "$d/pr-url.$key")" "$draft" "\${head#--head=}" 0 "\${repo%%/*}"
      else echo "[]"; fi
    elif [[ -f "$d/pr-list.json" ]]; then cat "$d/pr-list.json"
    elif [[ -f "$d/pr-url.$key" ]]; then printf '[{"url":"%s","headRefName":"%s","headRepositoryOwner":{"login":"%s"},"isCrossRepository":false}]\n' "$(cat "$d/pr-url.$key")" "\${head#--head=}" "\${repo%%/*}"
    elif [[ -f "$d/pr-url" && "$(cat "$d/pr-url")" == *"/$repo/pull/"* ]]; then printf '[{"url":"%s","headRefName":"%s","headRepositoryOwner":{"login":"%s"},"isCrossRepository":false}]\n' "$(cat "$d/pr-url")" "\${head#--head=}" "\${repo%%/*}"
    else echo "[]"; fi ;;
  "pr view")
    only "--repo --json --jq" "$@"
    if [[ -f "$d/slow-facts" ]]; then exec sleep 60; fi
    if [[ -f "$d/pull-facts.json" ]]; then cat "$d/pull-facts.json"; else echo "HTTP 502" >&2; exit 1; fi ;;
  "pr create")
    only "--repo --head --base --title --body-file --draft" "$@"
    if [[ " $* " == *" --draft "* ]]; then touch "$d/draft.$key"; fi
    if [[ -f "$d/fail-pr" ]]; then cat "$d/fail-pr" >&2; exit 1; fi
    if [[ -f "$d/fail-pr.$key" ]]; then cat "$d/fail-pr.$key" >&2; exit 1; fi
    echo "Creating pull request"
    echo "https://github.com/$repo/pull/7" | tee "$d/pr-url" "$d/pr-url.$key" ;;
  "pr edit")
    if [[ -f "$d/fail-edit" ]]; then cat "$d/fail-edit" >&2; exit 1; fi
    if [[ -f "$d/fail-edit.$key" ]]; then cat "$d/fail-edit.$key" >&2; exit 1; fi
    for a in "$@"; do [[ "$a" == --body-file=* ]] && cp "\${a#--body-file=}" "$d/edited-body" && cp "\${a#--body-file=}" "$d/edited-body.$key"; done; true ;;
  "pr ready")
    only "" "$@"
    if [[ -f "$d/fail-ready.$key" ]]; then cat "$d/fail-ready.$key" >&2; exit 1; fi
    rm -f "$d/draft.$key" ;;
  "api --method")
    if [[ "$4" == repos/*/check-runs?per_page=1 ]]; then
      if [[ -f "$d/fail-check-runs" ]]; then cat "$d/fail-check-runs" >&2; exit 1; fi
      echo 0
    else echo "unexpected gh call: $*" >&2; exit 2; fi ;;
  *) echo "unexpected gh call: $*" >&2; exit 2 ;;
esac
`,
    );
    chmodSync(this.bin, 0o755);
    this.issue({ title: "Fix the thing", body: "It breaks.", labels: [], url: "https://github.com/o/r/issues/12" });
  }

  issue(json: { title: string; body: string; labels: string[]; url?: string }): void {
    writeFileSync(join(this.dir, "issue.json"), JSON.stringify({ ...json, labels: json.labels.map((name) => ({ id: name, name })) }));
  }

  set(file: "fail-auth" | "fail-auth-inactive" | "old-gh" | "fail-help" | "fail-issue" | "fail-pr" | "fail-edit" | "fail-pr-status" | "fail-checks" | "fail-check-runs" | "fail-comment" | "pr-url" | "pr-list.json" | "pr-status.json" | "pull-facts.json" | "slow-facts" | `fail-pr.${string}` | `fail-edit.${string}` | `fail-ready.${string}` | `pr-now.${string}`, text: string | null): void {
    const path = join(this.dir, file);
    if (text === null) rmSync(path, { force: true });
    else writeFileSync(path, text);
  }

  // "issue view ghe.example.com": the GH_HOST of each call.
  hosts(): string[] {
    const path = join(this.dir, "gh-hosts");
    return existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : [];
  }

  calls(): string[][] {
    const path = join(this.dir, "calls");
    if (!existsSync(path)) return [];
    return readFileSync(path, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => line.split("\x1f"));
  }
}

export const GLAB_FIXTURES = join(repoRoot, "packages/runner/fixtures/glab");

export const watchFixture = (name: string): string => readFileSync(join(repoRoot, "packages/runner/fixtures/change-watch", name), "utf8");

export const glabFixture = (name: string): string => readFileSync(join(GLAB_FIXTURES, name), "utf8");

/**
 * A fake glab: records each call like GhStub, and some variables and the working folder of the last call (NAME=value
 * lines, "unset" when absent) in dir/env. Answers from files in dir: mr-list.json (mr list, open only),
 * mr-status.json (mr list --all), mr-view.json, reviewers.json and jobs.json (glab api, fails without them), mr-create.txt (default: the recorded fixture), and
 * fail-list / fail-status / fail-view / fail-create / fail-update (exit 1 with that text). mr create and mr update
 * copy their description file to dir/created-body and dir/updated-body. Like real glab without --head, a call in
 * a git repository writes remote.origin.glab-resolved-head into it, and a failed mr create writes a recovery file
 * under GLAB_CONFIG_DIR (only when that is set). After track(), each project keeps one merge request: mr create makes it
 * (as a draft with --draft; create-fails.<key> makes it and then fails), mr list shows it, and like real glab, mr update
 * with --title and without --draft drops the draft state. mr create and mr update refuse flags the runner must not pass.
 */
export class GlabStub {
  readonly dir: string;
  readonly bin: string;

  constructor(dir: string) {
    this.dir = dir;
    this.bin = join(dir, "glab");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      this.bin,
      `#!/usr/bin/env bash
d="$(dirname "$0")"
( IFS=$'\\x1f'; printf '%s\\n' "$*" ) >>"$d/calls"
: >"$d/env"
for v in GITLAB_HOST GLAB_CONFIG_DIR GLAB_NO_PROMPT NO_PROMPT GITLAB_API_HOST GITLAB_URI GITLAB_REPO GLAB_DEBUG_HTTP GLAB_ENABLE_CI_AUTOLOGIN GIT_CEILING_DIRECTORIES GIT_DIR; do
  printf '%s=%s\\n' "$v" "\${!v-unset}" >>"$d/env"
done
printf 'PWD=%s\\n' "$PWD" >>"$d/env"
if git rev-parse --git-dir >/dev/null 2>&1; then git config remote.origin.glab-resolved-head head; fi
body=""
all=""
repo=""
for a in "$@"; do
  case "$a" in
    --description-file=*) body="\${a#--description-file=}" ;;
    --repo=*) repo="\${a#--repo=}" ;;
    --all) all=1 ;;
  esac
done
fail() { if [[ -f "$d/$1" ]]; then cat "$d/$1" >&2; exit 1; fi; }
# Exits 2 on a flag the real command does not take here: only "<flags>" "$@".
only() { allowed="$1"; shift 3; for a in "$@"; do [[ "$a" == "--" ]] && break; [[ " $allowed " == *" \${a%%=*} "* ]] || { echo "unknown flag: $a" >&2; exit 2; }; done; }
key="$(printf '%s' "\${repo#https://*/}" | tr / _)"
branch=""
for a in "$@"; do [[ "$a" == --source-branch=* ]] && branch="\${a#--source-branch=}"; done
case "$1 $2" in
  "mr list")
    if [[ -f "$d/track" && -z "$all" ]]; then
      fail fail-list
      if [[ -f "$d/mr.$key" ]]; then printf '[{"iid":1,"state":"opened","source_branch":"%s","source_project_id":1,"target_project_id":1,"web_url":"%s"}]\n' "$branch" "$(cat "$d/mr.$key")"; else echo "[]"; fi
      exit 0
    fi
    if [[ -n "$all" ]]; then fail fail-status; f="$d/mr-status.json"; else fail fail-list; f="$d/mr-list.json"; fi
    if [[ -f "$f" ]]; then cat "$f"; else echo "[]"; fi ;;
  "mr view")
    fail fail-view
    cat "$d/mr-view.json" ;;
  "api --method")
    for a in "$@"; do case "$a" in */reviewers\\?*) f="$d/reviewers.json" ;; */jobs\\?*) f="$d/jobs.json" ;; esac; done
    if [[ -f "$d/slow-facts" ]]; then exec sleep 60; fi
    if [[ -f "$f" ]]; then cat "$f"; else echo "404 Not Found" >&2; exit 1; fi ;;
  "mr create")
    only "--repo --head --source-branch --target-branch --title --description-file --push --draft --yes" "$@"
    if [[ -f "$d/track" ]]; then
      echo "$repo/-/merge_requests/1" >"$d/mr.$key"
      if [[ " $* " == *" --draft "* ]]; then touch "$d/draft.$key"; fi
      cp "$body" "$d/created-body"
      if [[ -f "$d/create-fails.$key" ]]; then echo "timeout" >&2; exit 1; fi
      cat "$d/mr.$key"
      exit 0
    fi
    if [[ -f "$d/fail-create" && -n "$GLAB_CONFIG_DIR" ]]; then
      p="\${repo#https://*/}"
      mkdir -p "$GLAB_CONFIG_DIR/recover/$p" && echo '{}' >"$GLAB_CONFIG_DIR/recover/$p/mr.json"
    fi
    fail fail-create
    cp "$body" "$d/created-body"
    cat "$d/mr-create.txt" ;;
  "mr update")
    only "--repo --title --description-file --draft --ready --yes" "$@"
    fail fail-update
    if [[ " $* " == *" --ready "* ]]; then rm -f "$d/draft.$key"
    elif [[ " $* " == *" --draft "* ]]; then touch "$d/draft.$key"
    elif [[ " $* " == *" --title="* ]]; then rm -f "$d/draft.$key"; fi
    if [[ -n "$body" ]]; then cp "$body" "$d/updated-body"; fi ;;
  *) echo "unexpected glab call: $*" >&2; exit 2 ;;
esac
`,
    );
    chmodSync(this.bin, 0o755);
    this.set("mr-create.txt", glabFixture("mr-create.fake-api.txt"));
  }

  track(): void {
    writeFileSync(join(this.dir, "track"), "");
  }

  // After track(): whether the merge request of the project (group/name) is a draft.
  isDraft(project: string): boolean {
    return existsSync(join(this.dir, `draft.${project.replaceAll("/", "_")}`));
  }

  set(
    file: "mr-list.json" | "mr-status.json" | "mr-view.json" | "mr-create.txt" | "reviewers.json" | "jobs.json" | "slow-facts" | "fail-list" | "fail-status" | "fail-view" | "fail-create" | "fail-update" | `create-fails.${string}`,
    text: string | null,
  ): void {
    const path = join(this.dir, file);
    if (text === null) rmSync(path, { force: true });
    else writeFileSync(path, text);
  }

  read(file: "created-body" | "updated-body"): string {
    return readFileSync(join(this.dir, file), "utf8").trim();
  }

  // The variables and the working folder of the last call.
  env(): Record<string, string> {
    return Object.fromEntries(
      readFileSync(join(this.dir, "env"), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]),
    );
  }

  calls(): string[][] {
    const path = join(this.dir, "calls");
    if (!existsSync(path)) return [];
    return readFileSync(path, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => line.split("\x1f"));
  }
}

export const MERGE_FIXTURES = join(repoRoot, "packages/runner/fixtures/merge");

// The placeholders of the merge fixtures: the base commit, the delivered commit, the merge commit and its tree.
export const MERGE_SHAS = { base: "1".repeat(40), commit: "2".repeat(40), merge: "3".repeat(40), tree: "4".repeat(40) } as const;

export const mergeFixture = (name: string, project: string): string =>
  readFileSync(join(MERGE_FIXTURES, name), "utf8").replaceAll("owner/repo", project).replaceAll("group/repo", project).replaceAll('"owner"', `"${project.split("/")[0]}"`);

// The file name of an answer to `<cli> api <endpoint>`.
const apiKey = (endpoint: string): string => endpoint.replaceAll("/", "_").replaceAll("?", "@").replaceAll("&", "+");

/**
 * A fake gh or glab for the merge step. `api` calls answer from answers/api/<endpoint>, with the HTTP status in
 * <endpoint>.status when it is not 200 (an unknown endpoint is a 404). The change request list answers from
 * answers/list; the merge call accepts only the flags the runner may pass, fails with answers/merge-fails when it
 * exists, and otherwise moves answers/list.merged to answers/list and answers/api.merged/* over answers/api.
 */
export class MergeForgeStub {
  readonly dir: string;
  readonly bin: string;

  constructor(dir: string, cli: "gh" | "glab") {
    this.dir = dir;
    this.bin = join(dir, cli);
    mkdirSync(join(dir, "answers", "api"), { recursive: true });
    mkdirSync(join(dir, "answers", "api.merged"), { recursive: true });
    const list = cli === "gh" ? '"pr list"' : '"mr list"';
    const merge = cli === "gh" ? '"pr merge"' : '"mr merge"';
    const flags = cli === "gh" ? "--merge|--squash|--match-head-commit=*" : "--repo=*|--sha=*|--auto-merge=false|--yes";
    writeFileSync(
      this.bin,
      `#!/usr/bin/env bash
d="$(dirname "$0")"
a="$d/answers"
( IFS=$'\\x1f'; printf '%s\\n' "$*" ) >>"$d/calls"
printf '%s\\n' "$PWD" >>"$d/cwd"
if [[ "$1" == api ]]; then
  key="$(printf '%s' "\${@: -1}" | tr '/?&' '_@+')"
  [[ " $* " == *" --method GET "* ]] || { echo "not a GET" >&2; exit 4; }
  if [[ ! -f "$a/api/$key" ]]; then echo '{"message":"Not Found"}'; echo "gh: Not Found (HTTP 404)" >&2; exit 1; fi
  if [[ -f "$a/api/$key.status" ]]; then cat "$a/api/$key"; echo "gh: refused (HTTP $(cat "$a/api/$key.status"))" >&2; exit 1; fi
  cat "$a/api/$key"; exit 0
fi
repo=""
for x in "$@"; do case "$x" in --repo=*) repo="\${x#--repo=}"; repo="\${repo#https://*/}" ;; https://*/pull/*) repo="\${x#https://*/}"; repo="\${repo%/pull/*}" ;; esac; done
k="$(printf '%s' "$repo" | tr / _)"
pick() { if [[ -f "$a/$1.$k" ]]; then printf '%s' "$a/$1.$k"; else printf '%s' "$a/$1"; fi; }
case "$1 $2" in
  ${list}) f="$(pick list)"; if [[ -f "$f" ]]; then cat "$f"; else echo "[]"; fi ;;
  ${merge})
    for x in "\${@:3}"; do [[ "$x" == "--" ]] && break; case "$x" in ${flags}) ;; *) echo "unknown flag: $x" >&2; exit 2 ;; esac; done
    fails="$(pick merge-fails)"
    if [[ -f "$fails" && ! -f "$fails.merged" ]]; then cat "$fails" >&2; exit 1; fi
    f="$(pick list.merged)"; if [[ -f "$f" ]]; then cp "$f" "$(pick list)"; fi
    for f in "$a"/api.merged/*; do [[ -e "$f" ]] && cp "$f" "$a/api/"; done
    if [[ -f "$fails" ]]; then cat "$fails" >&2; exit 1; fi
    echo "merged" ;;
  *) echo "unexpected call: $*" >&2; exit 3 ;;
esac
`,
    );
    chmodSync(this.bin, 0o755);
  }

  api(endpoint: string, body: string, status = 200, afterMerge = false): void {
    const file = join(this.dir, "answers", afterMerge ? "api.merged" : "api", apiKey(endpoint));
    writeFileSync(file, body);
    if (status !== 200) writeFileSync(`${file}.status`, String(status));
    else rmSync(`${file}.status`, { force: true });
  }

  // project: the answer for this project only; absent: for every project without its own.
  list(body: string, afterMerge = false, project?: string): void {
    writeFileSync(join(this.dir, "answers", `${afterMerge ? "list.merged" : "list"}${project === undefined ? "" : `.${project.replaceAll("/", "_")}`}`), body);
  }

  // merged: the forge merges, and the call fails all the same (a timeout, a dropped connection).
  failMerge(stderr: string, project?: string, merged = false): void {
    const file = join(this.dir, "answers", `merge-fails${project === undefined ? "" : `.${project.replaceAll("/", "_")}`}`);
    writeFileSync(file, stderr);
    if (merged) writeFileSync(`${file}.merged`, "");
  }

  calls(): string[][] {
    try {
      return readFileSync(join(this.dir, "calls"), "utf8").trim().split("\n").filter(Boolean).map((line) => line.split("\x1f"));
    } catch {
      return [];
    }
  }

  cwds(): string[] {
    try {
      return readFileSync(join(this.dir, "cwd"), "utf8").trim().split("\n").filter(Boolean);
    } catch {
      return [];
    }
  }

  merges(): string[][] {
    return this.calls().filter((call) => call[1] === "merge");
  }
}

// Every answer of one change request on GitHub that can be merged: open, at the delivered commit, base not moved,
// classic protection with one required check, one passed check run, two changed files; and the answers after the merge.
export function githubMergeAnswers(stub: MergeForgeStub, project: string): void {
  const f = (name: string): string => mergeFixture(name, project);
  const { base, commit, merge } = MERGE_SHAS;
  const repos = `repos/${project}`;
  stub.list(f("github-pr-list.handmade.json"), false, project);
  stub.list(f("github-pr-list-merged.handmade.json"), true, project);
  stub.api(repos, f("github-repo.handmade.json"));
  stub.api(`${repos}/branches/main`, f("github-branch-main.handmade.json"));
  stub.api(`${repos}/rules/branches/main?per_page=100`, "[]");
  stub.api(`${repos}/commits/${commit}/check-runs?filter=latest&per_page=100`, f("github-check-runs.handmade.json"));
  stub.api(`${repos}/commits/${commit}/check-suites?per_page=100`, f("github-check-suites.handmade.json"));
  stub.api(`${repos}/commits/${commit}/status?per_page=100`, f("github-status.handmade.json"));
  stub.api(`${repos}/compare/${base}...${commit}`, f("github-compare.handmade.json"));
  stub.api(`${repos}/commits/${merge}`, f("github-merge-commit.handmade.json"));
}

export function gitlabMergeAnswers(stub: MergeForgeStub, project: string): void {
  const f = (name: string): string => mergeFixture(name, project);
  const { base, commit, merge } = MERGE_SHAS;
  const projects = `projects/${encodeURIComponent(project)}`;
  stub.list(f("gitlab-mr-list.handmade.json"), false, project);
  stub.api(`${projects}/merge_requests/3`, f("gitlab-mr.handmade.json"));
  stub.api(`${projects}/merge_requests/3`, f("gitlab-mr-merged.handmade.json"), 200, true);
  stub.api(projects, f("gitlab-project.handmade.json"));
  stub.api(`${projects}/repository/branches/main`, f("gitlab-branch-main.handmade.json"));
  stub.api(`${projects}/protected_branches/main`, readFileSync(join(MERGE_FIXTURES, "..", "forge-protection", "gitlab-protected-branch.handmade.json"), "utf8"));
  stub.api(`${projects}/repository/commits/${commit}/statuses?per_page=100`, f("gitlab-statuses.handmade.json"));
  stub.api(`${projects}/repository/compare?from=${base}&to=${commit}&straight=true`, f("gitlab-compare.handmade.json"));
  stub.api(`${projects}/repository/commits/${merge}`, f("gitlab-merge-commit.handmade.json"));
}

export interface PostHookOptions {
  body?: string;
  headers?: Record<string, string>;
  host?: string;
  method?: string;
  path?: string;
  address?: string;
  // Posts to this Unix socket instead of the port.
  socket?: string;
}

// A POST like the one Claude Code sends for an HTTP hook. Host and Origin are set by hand, which fetch does not allow.
export function postHook(port: number, options: PostHookOptions = {}): Promise<{ status: number; body: string; ms: number }> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const req = request(
      {
        ...(options.socket === undefined ? { host: options.address ?? "127.0.0.1", port } : { socketPath: options.socket }),
        method: options.method ?? "POST",
        path: options.path ?? "/hook",
        headers: { host: options.host ?? `127.0.0.1:${port}`, "content-type": "application/json", ...options.headers },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8"), ms: Date.now() - started }));
      },
    );
    req.on("error", reject);
    req.end(options.body ?? "{}");
  });
}
