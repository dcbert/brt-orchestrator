import { describe, expect, it } from "vitest";
import { brtCommand, ghLoginCommand, inCompose, installOf } from "./install.ts";
import { newRepoCommand, newRepoComposeAdd } from "./new-repo.ts";

describe("the commands of an install", () => {
  it("are docker compose commands only in the Docker install", () => {
    expect(inCompose({ BRT_COMPOSE: "1" })).toBe(true);
    expect(inCompose({})).toBe(false);
    expect(brtCommand("runner", "doctor web-shop", false)).toBe("node packages/runner/src/main.ts doctor web-shop");
    expect(brtCommand("runner", "doctor web-shop", true)).toBe("docker compose run --rm --no-deps worker doctor web-shop");
    expect(brtCommand("server", "ui-token", false)).toBe("node packages/server/src/main.ts ui-token");
    expect(brtCommand("server", "ui-token", true)).toBe("docker compose run --rm --no-deps orchestrator node packages/server/src/main.ts ui-token");
    expect(ghLoginCommand(true)).toBe("docker compose run --rm --no-deps --entrypoint gh worker auth login");
    expect(newRepoCommand({ alias: "web-shop", project: "my-org/web-shop" }, "go", undefined, true)).toBe(
      "docker compose run --rm --no-deps worker new-repo web-shop --project my-org/web-shop --template go",
    );
  });

  it("tells a worker of the Docker install, of the file for a worker, of another container and of the host apart", () => {
    expect(installOf({ BRT_COMPOSE: "1" }, true)).toBe("compose");
    expect(installOf({ BRT_COMPOSE: "runner" }, true)).toBe("compose_runner");
    expect(inCompose({ BRT_COMPOSE: "runner" })).toBe(false);
    expect(installOf({}, true)).toBe("container");
    expect(installOf({}, false)).toBeUndefined();
  });

  it("adds a new repo with the setup step where that gives the same alias, else in a shell", () => {
    expect(newRepoComposeAdd({ alias: "web-shop", project: "my-org/Web.Shop" }, "github")).toEqual({ where: "host", command: "docker compose run --rm --no-deps worker setup my-org/Web.Shop" });
    const line = `sed -i '/^REPOS=($/a "shop|shop|my-org/web-shop"' /var/lib/brt/workspace/agent-docs/workflow.env`;
    expect(newRepoComposeAdd({ alias: "shop", project: "my-org/web-shop" }, "github")).toEqual({ where: "worker", command: line });
    expect(newRepoComposeAdd({ alias: "web-shop", project: "my-org/web-shop" }, "gitlab")?.where).toBe("worker");
    expect(newRepoComposeAdd({ alias: "web-shop", project: "it's/broken" }, "github")).toBeNull();
  });
});
