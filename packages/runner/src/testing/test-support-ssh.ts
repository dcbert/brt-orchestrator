// For vi.hoisted: workspace.ts reads the git environment when it is loaded. So this file imports node modules only.

import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// ssh to github.com runs git on the bare repositories below the returned folder.
export function personSsh(): string {
  const dir = mkdtempSync(join(tmpdir(), "brt-person-ssh-"));
  writeFileSync(join(dir, "ssh.sh"), `cmd="\${@: -1}"\ncd "${dir}"\nif [[ -f on-fetch.sh && "$cmd" == git-upload-pack* ]]; then mv on-fetch.sh done.sh && bash done.sh >&2; fi\neval "$cmd"\n`);
  writeFileSync(join(dir, "gitconfig"), "[user]\n\tname = t\n\temail = t@example.invalid\n");
  process.env.GIT_SSH_COMMAND = `bash ${join(dir, "ssh.sh")}`;
  process.env.GIT_SSH_VARIANT = "simple";
  process.env.GIT_CONFIG_GLOBAL = join(dir, "gitconfig");
  return dir;
}

// The ssh script itself is written per test, for the forge of that test.
export function joinedSsh(): string {
  const dir = realpathSync(mkdtempSync(`${tmpdir()}/brt-joined-`));
  process.env.GIT_SSH_COMMAND = `${dir}/ssh`;
  return dir;
}
