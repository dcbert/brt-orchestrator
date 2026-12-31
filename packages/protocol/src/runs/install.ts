// The Docker install of compose.yaml sets this variable in both services, so messages name commands that work there.
export const COMPOSE_ENV = "BRT_COMPOSE";
// The capability of a runner in that install, so the web page names the same commands.
export const COMPOSE = "compose";
// The worker of deploy/docker-compose.runner.yml, where the variable is "runner", and a worker in another container.
// Only the commands that copy a file out of the worker differ for them.
export const COMPOSE_RUNNER = "compose_runner";
export const CONTAINER = "container";
export const installOf = (env: Record<string, string | undefined>, container: boolean): string | undefined =>
  inCompose(env) ? COMPOSE : env[COMPOSE_ENV] === "runner" ? COMPOSE_RUNNER : container ? CONTAINER : undefined;
export const inCompose = (env: Record<string, string | undefined>): boolean => env[COMPOSE_ENV] === "1";

// A command of BRT as a person types it: in the folder of the repo, on the machine of the server or of the worker.
// "run" works also while the server is stopped, and the image of the worker starts the runner by itself.
export const brtCommand = (part: "server" | "runner", args: string, compose: boolean): string =>
  part === "server"
    ? `${compose ? "docker compose run --rm --no-deps orchestrator " : ""}node packages/server/src/main.ts ${args}`
    : `${compose ? "docker compose run --rm --no-deps worker" : "node packages/runner/src/main.ts"} ${args}`;

// A new login of gh on the worker: the setup step keeps a login that is there.
export const ghLoginCommand = (compose: boolean): string => (compose ? "docker compose run --rm --no-deps --entrypoint gh worker auth login" : "gh auth login");
export const RESTART_COMPOSE_WORKER_COMMAND = "docker compose restart worker";
export const COMPOSE_WORKER_SHELL_COMMAND = "docker compose run --rm --no-deps --entrypoint bash worker";

// How a person gives the worker a Claude login. The images of BRT have no `claude` on PATH.
export const claudeLoginFix = (env: Record<string, string | undefined>): string =>
  inCompose(env)
    ? `Run \`${brtCommand("runner", "setup", true)}\`, then \`${RESTART_COMPOSE_WORKER_COMMAND}\`.`
    : env[COMPOSE_ENV] === "runner"
      ? "Run the setup step of the runner image, or give it an API key (docs/guides/runner-image.md), then restart the worker."
      : "As the runner's user, run `claude auth login`, or set `ANTHROPIC_API_KEY` for the runner and restart it.";
