# What is new

The changes that a person who uses or operates BRT notices, the newest first.

**Before every upgrade:** [make a backup](guides/docker.md#back-up-the-database).

## 0.2.0 (beta), 2 January 2027

You can now choose the coding agent of a run. Without a change of your settings BRT works with Claude only, as before.

**You may have to do something**

- Update the server first, then the workers: [Upgrade](guides/upgrading.md#steps). Nothing else is needed.
- Before you go back to 0.1.0, finish or stop the runs with another agent. The older server would start the ones in the queue with Claude: [Upgrade](guides/upgrading.md).

**New**

- **A second coding agent, experimental.** A worker can have Grok Build next to Claude, for [typed tasks](guides/typed-task.md). You choose the agent for each run or set a default. You have to add it yourself and log in with your own account at xAI; without that nothing changes: [Other coding agents](guides/coding-agents.md).
- **opencode, experimental too.** It does the same kind of runs as Grok Build with a model of your choice: a server on your own network or a hosted service. You set its address, model and prices for the worker: [opencode](guides/coding-agents.md#opencode).
- **Docker Desktop, experimental.** BRT was tried on a Mac with Apple Silicon and on Windows 11, and the host check no longer stops there: [what was tried](guides/docker.md#docker-desktop-on-a-mac-or-on-windows).

**Better**

- A worker in Docker has 30 seconds to stop, not 10, so it can end its sessions and save their state first.

## 0.1.0 (beta), 31 December 2026

The first version with a number, and the first public one. It is a **beta**: an upgrade can need manual steps.

**What it does**

- It takes a GitHub issue, a Jira ticket or a task that you type, and a Claude agent works on it in its own clone on your machine: [Ticket runs](guides/ticket-runs.md).
- Your tests and linters run before and after the change, and a read-only review follows. After a failure the agent gets up to 3 fix rounds.
- You get one evaluation: what the agent decided without you, the change, the results and the cost estimate. You approve it, ask for changes or discard it: [Evaluate a run](guides/evaluate-a-run.md).
- After your approval it pushes the branch and opens the pull request on GitHub. It never force-pushes and never pushes to a default branch.
- It runs on one machine with Docker, or with a server and workers on several machines: [Set up BRT for a team](guides/team.md).

**What it does not do**

- It does not promise correct code. Passing tests prove only what the tests test, and a repo without checks is not tested at all.
- It works only with Claude. It is made for Linux; Docker Desktop on a Mac or on Windows is [experimental](guides/docker.md#docker-desktop-on-a-mac-or-on-windows).
- It has no roles, no company sign-in and no hosted service.
- Tickets and merge requests on GitLab are not ready: they were never tried on a real GitLab. A [typed task](guides/typed-task.md) works on a repo from there.

**How to start**

With Docker and `git` on Linux, and a Claude Code login:

```sh
git clone https://github.com/dcbert/brt-orchestrator
cd brt-orchestrator
deploy/check-host.sh                                  # what this host is missing, with the fix
docker compose run --rm --no-deps worker setup        # git identity, Claude Code and GitHub logins, repos
docker compose up -d --build
docker compose logs orchestrator                      # the login token, at the first start
```

Then open http://127.0.0.1:7400. The [quick start](guides/quick-start.md) explains each step. To only try it, the sample repo needs no GitHub login.

**Known limits**

- [Automatic delivery](guides/automatic-delivery.md#what-stays-a-risk) is experimental and off by default: BRT only records what it would have done. There was no long trial on a real repo.
- The isolation is not complete: the server trusts what a worker reports, and code under test can reach the public internet. The [security model](reference/security.md) lists every open point.
- The Docker install was tested on Linux with amd64. On arm64 it was tried only on a Mac with Docker Desktop.
- No image is published: Docker builds both images on your machine.
- Costs are estimates, not a bill. You are responsible for the Claude login that you use: [Which Claude login you may use](guides/docker.md#which-claude-login-you-may-use).

## Before 0.1.0

A new install can skip this part. It is for an install from the time before the first version, when the entries had only the day of the change. Older changes are in [Upgrade](guides/upgrading.md).

### 29 December 2026

**You may have to do something**

- **A worker without Docker on Ubuntu 24.04 or later:** the runner now refuses to start when AppArmor stops the sandbox of sessions, and prints the commands that fix it. Before, on Ubuntu 26.04 it started, and every command of a run failed: [Ubuntu](guides/add-a-worker.md#ubuntu).

### 28 December 2026

**You may have to do something**

- A run whose worker opens targets with `BRT_SANDBOX_GATE_ALLOW` now names them on its evaluation page, and that stops [automatic delivery](architecture/automatic-delivery.md) for it: a person has to approve.
- A host name in `BRT_SANDBOX_GATE_ALLOW` no longer opens an address of the worker itself, a link-local or a cloud metadata address. If you need one, write the address: [Configuration](reference/configuration.md).
- The gates check now fails when a setup or gate command leaves files that no run can record, such as a filled submodule folder: [Submodules and Git LFS](guides/gates-from-a-template.md#submodules-and-git-lfs).
- The Docker worker now switches off the traffic of Claude Code that the work does not need: telemetry, error reports and update checks. The telemetry of `gh` is off too. To have one back, set an empty value: [What goes out](reference/security.md#what-goes-out). A worker without Docker is as before.
- `enrol` prints the settings for the worker in another form, and the token only once. The address has no port of BRT any more. A script that reads the last line of `enrol` must be changed.
- **Did you edit `deploy/docker-compose.yml`** for a TLS proxy? It now reads `BRT_TRUST_PROXY`, `BRT_TRUST_PROXY_FROM` and `BRT_ALLOW_INSECURE_WS` from `deploy/.env`. Write your values there before you take the new file, with `BRT_ALLOW_INSECURE_WS=0` if you had removed that line. Without them the server accepts connections without TLS again.
- **Reload each browser tab that was open during this upgrade.** From this version on, a tab says so itself.
- The web UI cannot be shown in a frame any more, and a proxy that adds a script to the page breaks it: [Headers](reference/security.md#login-and-the-web-ui).

**New**

- The worker image has Python 3.11 with `venv` and `pip`: a Python repo needs [no image of its own](guides/docker.md#tools-of-your-repos) any more. The image is about 0.1 GB larger.
- One line in `.env` adds [Go, Rust, Java, PHP, Ruby or C](guides/docker.md#tools-of-your-repos) to the worker.
- The setup step takes [a folder of your computer or an address of another git host](guides/docker.md#a-repo-that-is-not-on-github), for typed tasks and prompt runs.
- The worker [proposes gates](guides/gates-from-a-template.md#let-the-worker-propose-them) for a new repo, tries them and asks which ones to keep. `gates-init <repo>` does the same later.
- [Tests that need a database](guides/gates-from-a-template.md#tests-that-need-a-database): start one in the gate, or open one database of the network on a local port.
- BRT warns early when a repo has submodules or files of Git LFS, which a run does not get: [Submodules and Git LFS](guides/gates-from-a-template.md#submodules-and-git-lfs).
- [Set up BRT for a team](guides/team.md): the server and a worker on two machines, with TLS and a login for each person.
- [What goes out](reference/security.md#what-goes-out): the hosts that BRT talks to, and how to switch them off.
- [A certificate of your company](guides/runner-image.md#a-certificate-of-your-company) in the worker.
- An open decision that you accepted is not asked again when the agent repeats it with the same text. New and changed ones are marked: [Answer the open decisions](guides/evaluate-a-run.md#answer-the-open-decisions).
- [A harder example](examples/retry-failed-payments.md): a run where all tests passed and a customer would have paid twice, with the project to try it yourself.
- The decision page shows how much of the cost limit is left, and you can raise the limit there.
- The change of a notebook is also shown as the text of its cells.
- A tab that is from another version than the server says "BRT changed" and offers **Reload**. It asks first when you typed something that a reload could lose.
- An error that stops the page shows a message with **Reload the page** and **Open the Board**, not an empty page.

**Better**

- BRT names a required gate in which clearly fewer tests passed than before the change, with both numbers, also in the pull request. This stops automatic delivery: [What Check compares](guides/evaluate-a-run.md#what-check-compares).
- A Python environment that a gate makes, for example `.venv`, gives a warning only when a file in it changed in another way than by a normal install, and the warning names the file. Before, every run had the same warning. This needs an updated worker, and holds for runs that start after it.
- When a session changed a file in `node_modules` or in the Python environment of the setup, BRT runs the setup again before the gates. Some ways [stay open](architecture/sandbox.md#git-in-the-clone). Normal caches of tests and builds do not count. The same worker update is needed.
- The pages of a run show the Markdown that agents, reviewers and tickets write, and cut the work into its steps. A list beside the text takes you to each step.
- **Denials**, **Stats**, **Graph** and **Scene** of a run are buttons now, and a link leads back to the station that you left.
- The page of a run names the gate that checked nothing, and shows its output first.
- In a window of 1680 px or more the pages of a run use the free space: [the evaluation](guides/evaluate-a-run.md) shows the code, the output or the report beside the question that it belongs to.
- A page that the browser translates no longer goes blank. Most of BRT stays in English then: only the login page and some fixed explanations are translated. Texts of agents and tickets, states, numbers, buttons, dialogs and the whole evaluation stay as they are: [Troubleshooting](guides/troubleshooting.md).
- With the keyboard, the focus goes to the title of a new page. A screen reader hears one short sentence when a run needs you.
- The agent gets a copy of the packages that the setup downloaded, so it can build Rust, Go and Java projects itself. With large caches a session starts some seconds later: [Gates from a template](guides/gates-from-a-template.md).
- Gradle and Maven reach the network in setup and gates, and a run may have 256 connections open instead of 64: [Gates from a template](guides/gates-from-a-template.md).
- A run goes on after its session was stopped or killed at work: BRT removes the empty files that the session sandbox left in place of protected files, once the old processes are gone.
- After your last answer, the decision page says that the agent waits for your decision, and it names a change that you did not send.
- Titles of commits and pull requests are asked for in English, also for a task in another language: [Try a ticket run without a GitHub login](guides/typed-task.md). A title that is cut ends with "…", and the whole one stands below it.
- The commands that take a change to your computer name the computer they run on, also for a worker in Docker.
- The host check shows a short result and writes the output of the build to a file.
- The build of the worker image tries a download again, has a second address for git, and names the host that did not answer.
- The setup step no longer waits for ever when it runs without a terminal.
- A worker without a GitHub login can say so: answer no in the setup step, and Fleet shows no problem for it.
- The doctor names a program that the worker does not have, and how to install it.
- [Remove](guides/docker.md#remove) names everything that stays on the disk, with the command for each.
