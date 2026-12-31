import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { repoRoot } from "./sources.ts";

const read = (path: string): string => readFileSync(join(repoRoot, path), "utf8");
const lastUser = (path: string): string => [...read(path).matchAll(/^USER\s+(\S+)\s*$/gm)].at(-1)?.[1] ?? "";

describe("the user of the server container", () => {
  const [uid, gid] = lastUser("deploy/Dockerfile").split(":").map(Number);

  it("has a number that no account of a host is given, and that fits a user namespace", () => {
    for (const id of [uid, gid]) {
      expect(id).toBeGreaterThan(60000);
      expect(id).toBeLessThan(61184); // systemd gives these to services with a dynamic user
    }
    expect(read("deploy/Dockerfile.runner")).not.toContain(`--uid ${uid} `);
  });

  it("gets the volumes before it starts, in every compose file that runs it", () => {
    expect(read("deploy/volume-owner.sh")).toContain(`id="\${1:-${uid}}"`);
    for (const path of ["compose.yaml", "deploy/docker-compose.yml"]) {
      const compose = read(path);
      const server = /\n {2}orchestrator:\n([\s\S]*?)\n(?= {0,2}\S)/.exec(compose)?.[1] ?? "";
      expect(server, path).not.toMatch(/^\s+user:/m);
      expect(server, path).toContain("cap_drop: [ALL]");
      expect(server, path).toContain("no-new-privileges:true");
      expect(server, path).toMatch(/volume-owner:\s+condition: service_completed_successfully/);
    }
  });
});
