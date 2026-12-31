import { describe, expect, it } from "vitest";
import { identityCommands, takeHome } from "./take-home.ts";

const SHA = "abcdef0123456789abcdef0123456789abcdef01";
const PATCH = "/var/lib/brt/.local/share/brt/kept/r1.patch";
const kept = { file: "add-r1.patch", bytes: 10, branch: "feature/add-r1", base_sha: SHA, local_source: "/var/lib/brt/workspace/brt-sample", path: PATCH };
const commands = (capabilities: string[], over: object = {}) => takeHome({ ...kept, ...over }, "brt-sample", capabilities)[0]?.commands.map((command) => command.text);
const SWITCH = `git -C ./brt-sample switch -c feature/add-r1 ${SHA}`;
const AM = "git -C ./brt-sample am --keep-cr --whitespace=nowarn";

describe("the commands that take a kept change home", () => {
  it("are different for every way to install the worker", () => {
    expect(commands(["compose"])).toEqual(["docker compose cp worker:/var/lib/brt/workspace/brt-sample ./brt-sample", SWITCH, `docker compose exec -T worker cat ${PATCH} | ${AM}`]);
    const runner = "BRT_ENV_FILE=/dev/null docker compose -f deploy/docker-compose.runner.yml";
    expect(commands(["compose_runner"])).toEqual([`${runner} cp runner:/var/lib/brt/workspace/brt-sample ./brt-sample`, SWITCH, `${runner} exec -T runner cat ${PATCH} | ${AM}`]);
    expect(commands(["container"])).toEqual(["docker cp brt-runner:/var/lib/brt/workspace/brt-sample ./brt-sample", SWITCH, `docker exec brt-runner cat ${PATCH} | ${AM}`]);
    expect(commands([])).toEqual(["git clone /var/lib/brt/workspace/brt-sample ./brt-sample", SWITCH, `${AM} ${PATCH}`]);
  });

  it("name the computer, and the way to another one", () => {
    const steps = takeHome(kept, "brt-sample", ["compose"]);
    expect(steps[0]?.where).toContain("On the computer where BRT runs");
    expect(steps[1]?.where).toContain("another computer");
  });

  it("need the downloaded file for an older worker and for a repo with an address", () => {
    expect(commands(["compose"], { path: undefined })?.[2]).toBe(`${AM} add-r1.patch`);
    expect(commands(["compose"], { local_source: undefined })).toEqual([`git switch -c feature/add-r1 ${SHA}`, "git am --keep-cr --whitespace=nowarn add-r1.patch"]);
  });

  it("quote a path with special characters", () => {
    expect(commands([], { path: "/srv/a b/$(id).patch" })?.[2]).toBe(`${AM} '/srv/a b/$(id).patch'`);
    expect(identityCommands("brt-sample")[0]).toBe('git -C ./brt-sample config user.name "Your Name"');
  });
});
