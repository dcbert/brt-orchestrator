import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

// The runner starts sessions through the Agent SDK, which runs its own Claude Code binary from a package for the
// platform. The login it uses is the one of the runner's user (its Claude Code config folder), the same for every binary.

const own = createRequire(import.meta.url);

// The SDK's folder, from its main entry: its package.json is not exported. The platform package is resolved from
// there, as the SDK does it.
function sdkDir(): string | undefined {
  try {
    return dirname(own.resolve("@anthropic-ai/claude-agent-sdk"));
  } catch {
    return undefined;
  }
}

/** The Claude Code version the SDK runs, from the SDK's package.json; undefined when it cannot be read. */
export function bundledClaudeCodeVersion(): string | undefined {
  try {
    const dir = sdkDir();
    if (dir === undefined) return undefined;
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { claudeCodeVersion?: unknown };
    return typeof pkg.claudeCodeVersion === "string" ? pkg.claudeCodeVersion : undefined;
  } catch {
    return undefined;
  }
}

/** The binary of the SDK's platform package, as the SDK looks for it: glibc first, then musl on Linux. */
export function bundledClaudeBinary(platform: string = process.platform, arch: string = process.arch): string | undefined {
  const names = platform === "linux" ? [`${platform}-${arch}`, `${platform}-${arch}-musl`] : [`${platform}-${arch}`];
  const file = platform === "win32" ? "claude.exe" : "claude";
  const dir = sdkDir();
  const from = dir === undefined ? own : createRequire(join(dir, "package.json"));
  for (const name of names) {
    try {
      const bin = join(dirname(from.resolve(`@anthropic-ai/claude-agent-sdk-${name}/package.json`)), file);
      if (existsSync(bin)) return bin;
    } catch {
      // Not installed for this platform.
    }
  }
  return undefined;
}

export type ClaudeLogin = { ok: true; method: string } | { ok: false; reason: string };

/**
 * Runs `<bin> auth status --json` and reads whether a login is there. It calls no model and costs no tokens.
 * An older Claude Code without the command, or one that answers no JSON, gives ok: false with the reason.
 */
export function claudeLogin(bin: string, timeoutMs: number, env: NodeJS.ProcessEnv = process.env): Promise<ClaudeLogin> {
  return new Promise((resolve) => {
    execFile(bin, ["auth", "status", "--json"], { timeout: timeoutMs, env, maxBuffer: 256 * 1024 }, (err, stdout) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(String(stdout));
      } catch {
        resolve({ ok: false, reason: err ? `\`claude auth status\` failed: ${err.message.split("\n")[0]}` : "`claude auth status` gave no JSON" });
        return;
      }
      const status = parsed as { loggedIn?: unknown; authMethod?: unknown };
      if (status.loggedIn === true) resolve({ ok: true, method: typeof status.authMethod === "string" ? status.authMethod : "unknown" });
      else resolve({ ok: false, reason: "Claude Code has no login for the runner's user" });
    });
  });
}
