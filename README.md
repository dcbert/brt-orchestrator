<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/logo-dark.svg">
    <img alt="BRT Orchestrator" src="docs/assets/logo.svg" height="48">
  </picture>
</h1>

<p align="center"><b>The agent says it is done. What did it decide without you?</b></p>

<p align="center">Self-hosted web app that runs AI agents on your issues and tickets: your tests check each change, and you approve it before the pull request.</p>

<p align="center">
  <img alt="The evaluation page of a ticket run: the question &quot;The agent decided this without you. Is it fine?&quot; with the buttons Accept and Change" src="docs/assets/screenshots/post-evaluate.png" width="100%">
</p>

<p align="center">The evaluation page: one question at a time, then the change, then your decision.</p>

> I can start many coding agents, but then I have to read and test everything they did before I know what is safe to merge.

BRT Orchestrator (short: BRT) makes this work smaller. It does not remove it. You give it an issue or a prompt, and a Claude agent works on it in its own clone on one of your machines. For a ticket, your tests and linters run before and after the change, and a model reviews it. Then you read one evaluation, with the change, the results and the cost estimate, and you approve it, ask for changes or discard it.

**Start:** the [quick start](#quick-start), or the [docs](docs/README.md).

## Is BRT for you?

**It is for** software engineers, from one person to a whole team, who already use Claude Code and have tests they trust. One person needs a Linux machine with Docker, a Claude Code login, a GitHub login and a repo with a test command. To only try it, a [typed task](docs/guides/typed-task.md) on the sample repo needs no GitHub login. The Docker worker has Node.js and Python: for Go, Rust, Java, PHP, Ruby or C you set [one line](docs/guides/docker.md#tools-of-your-repos) and build it again. A team also needs a server behind TLS, a login for each person, and an agreement on who looks at the runs that wait.

**It is not for you, today, if** you:

- have no tests;
- need models other than Claude ([Grok Build and opencode](docs/guides/coding-agents.md) are an experiment, for typed tasks only), or a worker that runs directly on macOS or Windows, without Docker;
- need roles, company sign-in or a hosted service;
- need tickets or merge requests on GitLab. They are not ready: they were never tried on a real GitLab. A [typed task](docs/guides/typed-task.md) works on a repo from GitLab, another git host or a folder of your computer: you take the change home as a file. Jira tickets work with code on GitHub, tested on Jira Cloud.

**What we promise**

- In a ticket run, BRT pushes nothing before you ask for it and opens no pull request before your approval, unless you switched on automatic delivery.
- What is delivered is the version that was checked. BRT never force-pushes and never pushes to a default branch.
- Each run works in its own clone. BRT does not change your own checkout.

**What we do not promise**

- **Correct code.** Passing tests prove only what the tests test. A repo without checks is not tested at all, and BRT says so.
- **Stability.** This is a beta, version 0.2.0. An upgrade can need manual steps.
- **Safe automatic delivery.** It is experimental and off by default: BRT only records what it would have done. Switched on, it merges without a person.
- **Complete isolation.** The [security page](docs/reference/security.md) lists open points. For example, the server trusts what a worker reports, and code under test can reach the public internet.
- **Other systems.** BRT is made for Linux on amd64. Docker Desktop on a Mac with Apple Silicon and on Windows 11 is experimental: [what was tried](docs/guides/docker.md#docker-desktop-on-a-mac-or-on-windows).
- **Exact cost.** Amounts are estimates, not a bill.

[How BRT compares with other tools](docs/comparison.md), also when the answer is another tool. What we want to build next is in the [roadmap](docs/roadmap.md).

## Quick start

With [Docker](https://docs.docker.com/engine/install/) and [`git`](https://git-scm.com/downloads/linux) on Linux, the main way. The worker is enrolled for you, and no Node is needed:

```sh
git clone https://github.com/dcbert/brt-orchestrator
cd brt-orchestrator
deploy/check-host.sh                                  # what this host is missing, with the fix
docker compose run --rm --no-deps worker setup        # git identity, Claude Code and GitHub logins, repos
docker compose up -d --build
docker compose logs orchestrator                      # the login token, at the first start
```

Open http://127.0.0.1:7400, log in with the token and start a run. No GitHub login? Take the sample repo in the setup, [type a task](docs/guides/typed-task.md) and see the evaluation page. On a Mac or on Windows, Docker Desktop is [experimental](docs/guides/docker.md#docker-desktop-on-a-mac-or-on-windows), or [run BRT on a Linux server and open it through SSH](docs/guides/quick-start.md#from-a-mac-or-another-computer). A ticket run on one repo started on the page has [a cost limit of $10 by default](docs/guides/quick-start.md#what-a-run-uses).

The full steps, and the second way with Node and systemd, are in [docs/guides/quick-start.md](docs/guides/quick-start.md). Upgrade, backup and removal are in [docs/guides/docker.md](docs/guides/docker.md). A server and a worker on two machines, for a team: [docs/guides/team.md](docs/guides/team.md).

## What you get

<table>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/assets/screenshots/board.png" alt="Board: the working runs on the line from Prepare to Review, the queue below, and the runs that need you in a panel at the right">
      <b>Board.</b> One line of stations with every working run, the queue with the reason of each wait, and what needs you.
      Delivered runs show the state and checks of their pull request.
    </td>
    <td width="50%" valign="top">
      <img src="docs/assets/screenshots/run-graph.png" alt="Run page with the line of the run and the agent graph, the panel of a subagent open">
      <b>Run page.</b> The stations of the run, and every session and subagent of it, live, as a tree.
      Drill down to each agent's prompt, tool calls and result.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <img src="docs/assets/screenshots/fleet.png" alt="Fleet page with one row per machine with its state, health and slots, and the queued runs beside them">
      <b>Fleet.</b> One row per machine: state, health and slots.
      A machine that does not confine its runs, or whose preflight failed, says so in its row; the rest is in its panel.
    </td>
    <td width="50%" valign="top">
      <img src="docs/assets/demo.gif" alt="The 3D fleet scene: runs work on seven machines, one run starts to wait for evaluation and its beam appears, a click flies to its machine and back">
      <b>3D scene.</b> The same machines and runs, live. A beam marks a run that waits for you.
    </td>
  </tr>
</table>

The pictures show made-up machines and runs; [scripts/brand](scripts/brand/README.md) makes them.

You start work from a web page, from Claude Code or on a schedule, and you see every run and every agent it spawns live. A ticket run goes through these stages:

```mermaid
flowchart LR
  prepare --> baseline --> implement --> gates
  gates -- "failed" --> fix
  fix --> gates
  gates -- "passed" --> review
  review -- "blocker, once" --> fix
  review -- "no blocker" --> evaluate
  evaluate -- "request changes" --> implement
  evaluate -- "approve" --> deliver
  gates -- "still failing after 3 fixes" --> attention["needs attention"]
```

The parts are explained in [concepts](docs/concepts.md). BRT is built on the [prime-directive workflow](https://github.com/dcbert/prime-directive-workflow): the agents follow the same rules as in a terminal.

## Security model

A run executes code that an agent wrote. Layers confine it, and the Fleet page shows, per machine, which ones are on:

- **Run the runner as its own Unix user.** Code that a gate runs is code the agent wrote. `deploy/install-runner.sh --system` prints the steps for a dedicated user `brt` and a hardened system unit; give that user a forge login that reaches only the repos it works on.
- **Gate sandbox.** Setup and gate commands run under bubblewrap: read-only filesystem except the clone, hidden home folder and logins, network only to public addresses through the runner's gate proxy.
- **Session sandbox.** The Bash tool of sessions runs in Claude Code's own sandbox.
- **Policy.** File tools of a session write only inside the run's clone; unless automatic delivery is on for the repo (off by default; see [Automatic delivery](docs/architecture/automatic-delivery.md)), nothing is pushed before your approval unless you ask for the run branch to try the change, no change request is opened before your approval, and nothing is merged.

[What is closed and what is open](docs/reference/security.md).

## Documentation

[docs/](docs/README.md) lists every page. Most used: [quick start](docs/guides/quick-start.md), [install with Docker](docs/guides/docker.md), [ticket runs](docs/guides/ticket-runs.md), [evaluate a run](docs/guides/evaluate-a-run.md), [troubleshooting](docs/guides/troubleshooting.md).

## Development

```sh
npm ci
npm run check   # lint, typecheck, tests
```

See [CONTRIBUTING.md](CONTRIBUTING.md) to report something or to send a change.

To report a security problem, see [SECURITY.md](SECURITY.md).

## Licence

Copyright 2026 [Davide Bert](https://davidebert.it/projects/brt-orchestrator) (@bertdev on X). [Apache License 2.0](LICENSE). Parts made by others keep their own licences, see [THIRD-PARTY.md](THIRD-PARTY.md). BRT works with Claude Code and the Claude Agent SDK, which are not part of this licence: they are under Anthropic's terms. You are responsible for the Claude login you use: see [Which Claude login you may use](docs/guides/docker.md#which-claude-login-you-may-use).
