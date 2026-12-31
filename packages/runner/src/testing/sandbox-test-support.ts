import { readlinkSync } from "node:fs";
// Apart from test-support.ts: sandbox.ts loads workspace.ts, which reads the git environment at import, and some tests
// set that environment before they load it.
import { probeSandbox, type GateSandbox } from "../sandbox/sandbox.ts";

// Why a test of the real gate sandbox has to be skipped here, or "" when it can run. BRT_TEST_REQUIRE_SANDBOX=1 is for
// hosts that must have the sandbox (the runner-image job in CI): there a failed check fails the test.
export async function sandboxMissing(gates: GateSandbox, stateDir: string): Promise<string> {
  const probed = await probeSandbox(gates, stateDir);
  if (probed.ok) return "";
  const why = `the gate sandbox does not work here: ${probed.error}`;
  if (process.env.BRT_TEST_REQUIRE_SANDBOX === "1") throw new Error(why);
  return why;
}

// Says "host" in the network of this process, else the number of interfaces. The number of the host changes when a
// container starts, so no test compares it.
export const networkOfGate = (): string => `[ "$(readlink /proc/self/ns/net)" = "${readlinkSync("/proc/self/ns/net")}" ] && echo host || grep -c : /proc/net/dev`;
