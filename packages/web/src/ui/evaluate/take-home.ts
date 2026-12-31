import { COMPOSE, COMPOSE_RUNNER, CONTAINER, type EvidencePack } from "@brt/protocol";

type Kept = NonNullable<EvidencePack["kept"]>;

// where: the computer that the commands run on, as a sentence.
export type HomeStep = { where: string; commands: { text: string; label: string }[] };

export const shellWord = (value: string): string => (/^[A-Za-z0-9._/:-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`);

// How a command reaches into the container of the worker. The compose files name the variable in their mounts, so Compose
// wants a value also for a copy, which does not read it.
const DOCKER: Record<string, { copy: string; read: string; where: string }> = {
  [COMPOSE]: { copy: "docker compose cp worker:", read: "docker compose exec -T worker cat ", where: "On the computer where BRT runs, in the folder of BRT." },
  [COMPOSE_RUNNER]: {
    copy: "BRT_ENV_FILE=/dev/null docker compose -f deploy/docker-compose.runner.yml cp runner:",
    read: "BRT_ENV_FILE=/dev/null docker compose -f deploy/docker-compose.runner.yml exec -T runner cat ",
    where: "On the computer where the worker runs, in the folder of BRT.",
  },
  [CONTAINER]: { copy: "docker cp brt-runner:", read: "docker exec brt-runner cat ", where: "On the computer where the worker runs. Put the name of its container in place of brt-runner, if it has another one." },
};

const APPLY = "am --keep-cr --whitespace=nowarn";

/**
 * The commands that bring a kept change into a clone of the person. A repo without an address is only on the worker, so
 * the clone and the change are both taken there, without the file that the browser saved on maybe another computer.
 */
export function takeHome(kept: Kept, folder: string, capabilities: readonly string[]): HomeStep[] {
  const file = shellWord(kept.file);
  if (kept.local_source === undefined) {
    return [
      {
        where: "In your own clone of the repo, on the computer that has the downloaded file (fetch first if the clone is older than the run). Put the path of the file in place of its name:",
        commands: [
          { text: `git switch -c ${kept.branch} ${kept.base_sha}`, label: "Copy the switch command" },
          { text: `git ${APPLY} ${file}`, label: "Copy the apply command" },
        ],
      },
    ];
  }
  const docker = DOCKER[[COMPOSE, COMPOSE_RUNNER, CONTAINER].find((install) => capabilities.includes(install)) ?? ""];
  const target = shellWord(`./${folder}`);
  const source = kept.local_source;
  const get = docker === undefined ? `git clone ${shellWord(source)} ${target}` : `${docker.copy}${shellWord(source)} ${target}`;
  const apply = kept.path === undefined ? `git -C ${target} ${APPLY} ${file}` : docker === undefined ? `git -C ${target} ${APPLY} ${shellWord(kept.path)}` : `${docker.read}${shellWord(kept.path)} | git -C ${target} ${APPLY}`;
  return [
    {
      where: `${docker?.where ?? "On the computer where the worker runs, as the user of the worker."} ${kept.path === undefined ? "The last command needs the downloaded file there: put its full path in place of its name. " : ""}There must be no folder ${folder} there yet:`,
      commands: [
        { text: get, label: "Copy the command that gets the repo" },
        { text: `git -C ${target} switch -c ${kept.branch} ${kept.base_sha}`, label: "Copy the switch command" },
        { text: apply, label: "Copy the apply command" },
      ],
    },
    {
      where: `Only when you work on another computer: run this there, to get the folder with your change. Put your own user, server and path in it:`,
      commands: [{ text: `git clone user@server:path/to/${shellWord(folder)}`, label: "Copy the command for another computer" }],
    },
  ];
}

// git makes a commit only for a person with a name. `folder`: the clone that the commands above made.
export const identityCommands = (folder: string | undefined): string[] => {
  const git = folder === undefined ? "git" : `git -C ${shellWord(`./${folder}`)}`;
  return [`${git} config user.name "Your Name"`, `${git} config user.email "you@example.com"`];
};
