# Workspace kit files

A worker reads what it works on from a workspace folder, the *workspace kit* of the [prime-directive workflow](https://github.com/dcbert/prime-directive-workflow). The runner finds it in `BRT_WORKSPACE_ROOT`, or in the nearest parent folder of its checkout that holds `agent-docs/workflow.env`.

| File | Read by | Purpose |
|---|---|---|
| `agent-docs/workflow.env` | runner | Repos, forge, tracker, ticket key and default branch. |
| `agent-docs/gates.json` | runner | Setup and gate commands per repo, and the repo's sandbox settings. |
| `agent-docs/hooks/commit-msg` | runner | Checks the commit title of every delivery. |
| `agent-docs/lib/lib.sh` | runner | The kit's own `workflow.env` loader, used to list the repos. |
| `agent-docs/skills.json` | runner | More skills for the runs: a list for all repos and a list per repo. See [below](#agent-docsskillsjson). |
| `.claude/agents`, `.claude/skills`, `AGENTS.md`, `CLAUDE.md` | sessions | Copied into every run workspace, so sessions follow the same rules as in a terminal. A `CLAUDE.md` is written with its `@AGENTS.md` import inlined. |

`agent-docs/` itself is not copied into the run workspace: the runner reads these files from the workspace root, so a session cannot change them. Restart the runner after you change `workflow.env`.

## `agent-docs/workflow.env`

The kit loads this file and refuses it without the keys it requires. The runner never runs it: it reads the values as written, without expansion, and uses only these keys.

| Key | Default | Meaning |
|---|---|---|
| `REPOS` | required | One entry per repo: `"path\|alias\|project"`. `path` is under the kit's `WORKSPACE_ROOT`, `alias` is the name BRT uses everywhere, `project` is the project on the forge (`owner/name` on GitHub, `group/name` or `group/subgroup/name` on GitLab). |
| `DEFAULT_BRANCH` | `main` | The base branch of runs. |
| `TICKET_KEY` | `GH` | The key part of ticket codes for runs named by an issue number (`GH` in `GH-12`). The branch is `<type>/<KEY>-<n>`. On a Jira worker it is also the Jira project that [schedules](../guides/schedules.md#jira-tickets) search and the preflight looks for. |
| `FORGE` | `github` | `github` (uses `gh`) or `gitlab` (uses `glab`). |
| `FORGE_HOST` | from the `origin` URL | The web host of the forge (`host` or `host:port`). Set it when the origin URL uses an ssh alias. |
| `TRACKER` | `github` | `github` (issue numbers, through `gh`) or `jira` (ticket keys such as `PROJ-123`, through `twg`). A GitHub tracker next to `FORGE="gitlab"` is refused. A kit whose loader does not know this key refuses the whole file: set [`BRT_TRACKER`](configuration.md) for the runner instead, and leave this line out. When both are set they must be the same. |

Example for GitHub:

```sh
WORKSPACE_ROOT="/home/you/Projects/workspace"
DEFAULT_BRANCH="main"
TICKET_KEY="GH"
COMMIT_TYPES="feat|fix|refactor|test|docs|chore|ci"
FORGE="github"
REPOS=(
  "solar|solar|you/solar"
)
```

**Jira tickets work with code on GitHub, tested on Jira Cloud**, with `BRT_TRACKER=jira` in the env file of the runner. **Tickets and merge requests on GitLab are not ready: they were never tried on a real GitLab.** A [typed task](../guides/typed-task.md) works on a repo from there.

`WORKSPACE_ROOT` and `COMMIT_TYPES` are keys of the kit, not of BRT. An example for Jira is in [gitlab-jira.md](../guides/gitlab-jira.md#4-set-the-project-in-agent-docsworkflowenv). How BRT chooses the forge host and why it refuses some origin hosts is in [ticket-runs.md](../guides/ticket-runs.md#forge-and-tracker).

## `agent-docs/gates.json`

One entry per repo alias. A repo without an entry runs no gates, and the evaluation screen says that nothing mechanical checked the run.

```json
{
  "solar": {
    "setup": [{ "cmd": "python -m venv .venv && .venv/bin/pip install -e '.[dev]'" }],
    "start": ".venv/bin/solar --once",
    "gates": [
      { "id": "tests", "cmd": ".venv/bin/pytest --junitxml=$BRT_OUT/junit.xml", "parser": "junit" },
      { "id": "lint", "cmd": ".venv/bin/ruff check src tests", "required": true }
    ]
  }
}
```

- You write this file, so its commands are trusted. They run in the run workspace with `bash -c`. Without the session sandbox, an implement session may run exactly the gate commands without a `cwd` (in a [workspace run](../guides/workspace-runs.md) also the setup commands), and no other program that writes. Review, planning, verify-only and prompt sessions may run none of them.
- A gate with `"parser": "junit"` is judged by the names of its failing tests against the baseline, never by totals. Any other gate is judged by its exit code.
- A repo without an entry runs no gates. The evaluation screen then says that nothing mechanical checked the run.
- Gate commands run with `CI=1`.
- To get a proposal for a common stack (Node with npm, Python with pytest, Go, Rust, Java with Maven or Gradle), run `node packages/runner/src/main.ts gates-init <repo>` on the worker, or make the text with **Set up gates** in the web page and put it in this file yourself. See [Add gates from a template](../guides/gates-from-a-template.md).
- The runner's preflight reports per repo whether this file gives it gates (check `gates`): `ok`; `warn` with "no gates defined: runs will not be verified" when there is no file, no entry or an entry without a gate; `failed` when the file is not valid or the gate sandbox refuses the repo's sandbox settings, because a run then stops in prepare. The Fleet page and the New run page show it before a run starts. The check `content` is there only for a repo with submodules or Git LFS files, always as `warn`: a run does not get them.

### Fields

| Field | Default | Meaning |
|---|---|---|
| `setup[].cmd` | required | A command run in a new run workspace before the baseline: install dependencies, build. It runs again after a base merge, and when the [installed packages](../guides/evaluate-a-run.md#what-check-compares) changed, so it must work a second time. Setup always has the network. |
| `setup[].cwd` | repo root | Folder, relative to the repo root. |
| `setup[].timeout_ms` | `900000` | Timeout of the step, at most `2147483647`. |
| `gates[].id` | required | 1 to 60 letters, digits, `_`, `.` or `-`. No `:` (ids with `brt:` are the orchestrator's own checks), and not `.` or `..`. |
| `gates[].cmd` | required | The command. Every command gets `BRT_OUT`, a folder for its output files. |
| `gates[].cwd` | repo root | Folder, relative to the repo root. |
| `gates[].parser` | none | `junit`: the command must write `$BRT_OUT/junit.xml`, and the gate is judged by the names of failing tests. |
| `gates[].required` | `true` | A gate that is not required is shown but does not block. |
| `gates[].timeout_ms` | `900000` | Timeout, at most `2147483647`. A gate that does not finish counts as `error`. The time the gate sandbox needs to close after the command ended does not count. |
| `start` | none | How a person starts the change to try it on their own machine, at most 500 characters. The evaluation shows it with the `setup` commands. BRT never runs it. Every user of the server sees both, so put no secret in them: the page hides the value of `NAME=value` when the name ends in `KEY`, `TOKEN`, `SECRET`, `PASSWORD` or similar, but it cannot know every secret. A command over 500 characters is shown cut and cannot be copied. |
| `sandbox` | none | The repo's sandbox settings, see below. Unknown keys are refused. |

### How a gate round is judged

The pipeline judges each round against round 0, the baseline on the base commit. Totals of tests are never compared.

| Verdict | When |
|---|---|
| `passed` | Exit code 0. With `parser: "junit"`: no failing test name that the baseline does not have. |
| `failed` | Anything else. |
| `baseline_broken` | The gate failed on the baseline too, and it has no JUnit parser, or no test passes with or without the change: BRT cannot tell old from new failures. The gate does not block, and it checked nothing. When this holds for every required gate, the page says "Nothing was checked". |

A gate without a junit parser that ends with exit code 126 (not executable) or 127 (command not found) did not run. Its result is `error`, not a failure of the code. On the change it counts as `failed`; on the base commit it excuses nothing. This also holds for a script that returns one of these codes itself, so give such a script another code for a normal failure.

A round passes when no required gate is `failed`. The orchestrator adds its own checks to every round, shown as rows with these ids: `brt:empty-diff` (the run changed nothing), `brt:diff-size` (more than 5,000 changed lines), `brt:diff-capture` (the change could not be captured) and `brt:diff-truncated` (the patch is too large to show in full). A change that is only too large gets no fix round: after the review the run asks you about its size.

A constraint of the shared memory with a check adds one more row, `brt:constraint:<node id>`: the orchestrator compares the paths of the changed files with the patterns that a person saved. A row in the mode `block` is required, so a broken constraint fails the round; in the mode `warn` (the default) it does not. The checks are fixed at the first gate round after a change and stay the same for the run. `brt:constraint:unread` says that they could not be read; `brt:constraint:unlisted` and `brt:constraint:uncovered` say that the constraints of a repo of a workspace run were not checked. With memory off there is no such row. See [Constraint checks](memory.md#constraint-checks).

### Sandbox settings of a repo

A repo that fails in the gate sandbox can change it for itself with `"sandbox"` in its entry, next to `setup` and `gates`:

```json
"sandbox": { "home_ro": ["tools/android-sdk"], "home_rw": [".gradle/caches"], "network": false }
```

`home_ro` names more folders of the worker's home folder that setup and gate commands may read. `home_rw` names more folders they may write (tool caches). `"network": false` runs the gates of this repo without the network; it cannot give the network on a worker with `BRT_SANDBOX_GATE_NET=0` (setup always has it). Each key is optional; a repo without `sandbox` gets the worker's settings and nothing more.

**Everything you name here is open to code that an agent wrote.** The runner refuses only names it knows: the known logins and key stores (`.ssh`, `.npmrc`, `.config/gh`, `.claude*`, `.kube`, `.m2/settings.xml`, `.gradle/gradle.properties`, `.mozilla`, the keyrings and the like), any folder inside one or that holds one (so a bare `.config`, `.local`, `.m2` or `.gradle` is refused), a path that is absolute, has `..` or is a link, a read-only folder that overlaps a writable one, and, to write, the known folders of programs and start files (`bin`, `.local/bin`, `.nvm`, `.cargo`, `.npm-global`, `.gradle/init.d`, everything under `.config`, and the like) and a folder that is a git checkout or holds one right below it. It does not find a secret or a program in a folder it does not know. A writable folder is shared: one run can leave a file there that the next run, or you, later execute. Name the narrowest folder that works. The check runs again at every start, so a file that a gate leaves can stop later runs of the repo: when a gate creates a `.git` entry in a writable folder or right below it, each later run is refused with a message that names the path, until you remove that entry on the worker.

The runner reads the file from the worker's workspace when the run is prepared, never from the clone, so a run cannot change its own sandbox. The evaluation screen shows what the repo's settings changed, next to the gate results.

### Sandbox hints

When a gate fails in the sandbox, the details of the gate name what the sandbox denied: a path the sandbox hides, a folder that is read-only there, or a host the gate could not reach without the network. Each hint names the setting that would allow it (`sandbox.home_ro`, `sandbox.home_rw`, `sandbox.network`, or `BRT_SANDBOX_GATE_NET` on the worker), or says why no setting can (a login, the runner's own folders). The runner checks each path itself after the failure; the path or host still comes from the gate's output, which agent-written code can print. So a setting is shown only when the base commit named the same thing too, and never for a login folder, a whole top-level folder of the home folder or a folder that holds a file with a known login name. Open only what the repo really needs. A hint never changes the result of a gate.

### Test the settings: `doctor`

To test the settings of a repo without a run, run the doctor on the worker, as the runner's user and with its environment (for the systemd unit: `BRT_ENV_FILE=~/.config/brt/runner.env`):

```bash
node packages/runner/src/main.ts doctor <repo>
```

It clones the repo's checkout into a new run directory under the runner's state folder, runs the setup and the gates there as the baseline of a run runs them (the same check of `gates.json`, the same gate sandbox, the same environment without forge and tracker logins), and prints each result with its output and the sandbox hints. It needs no server, no runner token and no Claude Code login, and it starts no session. It never writes into your checkout. At the end it removes the run directory and prints its path. The exit code is 1 when a setup step or a required gate fails, and 2 for a wrong command line.

## `agent-docs/skills.json`

With this file you give the runs more skills than the kit's own `.claude/skills`: some for every repo, some for one repo only. The file is optional.

```json
{
  "global": ["agent-docs/skills/release-notes"],
  "repos": {
    "solar": ["agent-docs/skills/gpu-notes", "agent-docs/skills/team-conventions"]
  }
}
```

- `global`: skills for the runs of every repo. `repos`: skills for the runs of one repo, by its alias in `workflow.env`. Each list has at most 50 entries. Unknown keys are refused. The file is at most 64 KiB.
- Each entry is the path of a skill folder, from the workspace folder (the one that holds `agent-docs/`). The name of the folder is the name of the skill. The folder must hold a `SKILL.md`.
- The runner reads the file and the skill folders from the worker's workspace when the run is prepared, never from the clone. A run cannot change them. You do not need to restart the runner after a change.
- A skill declared for a repo is copied into the runs of that repo and into no other run. In a workspace run the global skills go to the root of the run workspace, and the skills of a repo go into the clone of that repo.
- The copies are kit files: a session cannot write them, and they are never delivered. The runner hides them from git with `info/exclude`, and it also takes exactly these files out of every capture of the change. So a `.gitignore` of the repo that takes `.claude` back (`!/.claude/`) cannot put the operator's text into the change request. The same holds for the other kit files in a clone.

### What the runner refuses

A skill is text and code that the session can read and run. The runner copies a declared skill only when all of this is true. Otherwise the run is not prepared, and the message names the skill and the reason.

| Check | Refused |
|---|---|
| The path stays in the kit | An absolute path, `..`, an empty segment, a `.git` segment, a backslash, and a path where any folder is a link. |
| The skill name | A folder name with other characters than ASCII letters, digits, `.`, `_`, `-`, with more than 64 characters, or one that starts with a dot. Two skills of one list with the same name (letter case does not count). A `name` in `SKILL.md` that is not the name of the folder. |
| Only plain files and folders | A link, a socket, a device or a FIFO anywhere in the skill folder, and folders more than 8 levels deep. |
| No instruction files, settings or hooks | A file or folder named `CLAUDE.md`, `CLAUDE.local.md`, `AGENTS.md`, `settings.json`, `settings.local.json`, `managed-settings.json`, `hooks` or `hooks.json` at any depth, in any letter case. Every name that starts with a dot (`.claude`, `.mcp.json`, `.gitignore`). A `hooks` key in the front matter of `SKILL.md`. |
| A front matter the runner can read for sure | The block between the `---` lines of `SKILL.md` must use a small strict form, see below. |
| Plain names | A name with characters other than ASCII letters, digits, spaces and `. _ + @ -`, a name that ends with a space, and two names in one folder that differ only in letter case. |
| Size | All declared skills of one run together: more than 512 KiB or more than 200 files. The check runs while the lists are read, and the message names the skill that goes over the limit. |

**Front matter of a declared `SKILL.md`.** The first line is exactly `---`, and a line `---` closes the block. Each key is a plain word at the start of a line (`name: value`). An indented line or a `- ` line is allowed only below a key that has no value on its own line, or that starts a block text with `|` or `>`. The runner refuses everything else, because another YAML reader could find a `hooks` key there that the runner does not see: an indented first key, a flow mapping (`{name: x, hooks: {...}}`), a quoted key (`"ho\x6fks":`), a `? key` entry, a tab at the start of a line, a key written twice, a `...` line, and the characters U+0085, U+2028 and U+2029. Write a long description on one line or as a `|` block.

The size limit is there because skills use the context window of the model: the description of every skill is in the context of every session, and the files are read when the skill is used. Declare few and short skills.

The limits of sessions stay as they are for declared skills: hooks are off in every run session, and no skill can bring a settings file into the clone.

### Which skill wins

When two sources have a skill of the same name, one wins and the other is not copied. Names are compared without the letter case of ASCII letters only; any other character must be equal. The name of a repo's own skill is the name of its folder and also the `name` in the front matter of its `SKILL.md`: a declared skill loses to both. The order, first wins:

1. The repo's own `.claude/skills/<name>` (the repo wins over the operator).
2. A skill that `skills.json` declares for the repo.
3. A skill that `skills.json` declares in `global`.
4. A skill of the kit's own `.claude/skills`.

A skill is copied whole or not at all: the files of two sources are never mixed in one skill folder. A skill that lost is listed in the evidence pack under "Skills not loaded", with the reason, and a declared one also in a `[warn]` line of the run log.

In a workspace run the session starts at the root of the run workspace, above the clones. Rules 2 to 4 apply at that root for the global and the kit skills, and rules 1 and 2 apply in each clone. A global skill and a repo's own skill of the same name are then both in the run, at different levels; the evidence pack lists both.

The repo's own `AGENTS.md`, `CLAUDE.md` and `.claude` folder are still loaded, as before. The kit does not replace them.

### What the evidence pack shows

When the run is prepared, the runner lists what the sessions are told: the instruction files (`AGENTS.md`, `CLAUDE.md`, `CLAUDE.local.md` at the root, `CLAUDE.md` in sub-folders, `.claude/rules`), the skills and the agent definitions. Each entry has its name, its path, its source (`repo`, `kit`, `declared_global` or `declared_repo`), its SHA-256 hash and its text (for a skill: the text of `SKILL.md`, and the name and hash of every file). The list goes to the server in `workspace.prepared` and is shown on the evaluation screen under "What the agent was told". The runner reads plain files only and follows no link of the repo.

The list has limits, because a repo chooses its own file names and sizes. Sizes are UTF-8 bytes, and a text is never cut inside a character. The hash is always of the whole file.

| Limit | Value |
|---|---|
| Entries | 200 |
| Text of one entry | 64 KiB |
| Text of the whole list | 256 KiB; the files of the repo use at most 192 KiB of it, and its instruction files at most 128 KiB, so the text of the kit and of the declared skills always has room |
| The whole list as JSON (names, paths, file lists, text) | 768 KiB; the file list of one skill is cut when the entry without its text is above 32 KiB |
| Files read to make the list | 32 MiB, each file at most 4 MiB |

What the runner copied itself (kit and declared skills, kit agent definitions and documents) is listed first, so files of the repo cannot take its place. When a limit is reached the runner stops reading, and the screen says that the list is not complete.

## The commit-msg hook

The runner checks the commit title of every delivery with `agent-docs/hooks/commit-msg` of the kit. The title is `type(KEY-n): subject` (or `type(PROJ-123): subject` for a ticket named by a key); the subject comes from the implement session's report. When the hook refuses the title, nothing is committed and the delivery fails at `commit_msg`.

## Environment of setup steps, gates and sessions

- Sessions, setup steps and gate commands do not get the `GIT_*` variables of the runner's own environment, except a short allowlist: the config file variables (`GIT_CONFIG_GLOBAL`, `GIT_CONFIG_SYSTEM`, `GIT_CONFIG_NOSYSTEM`), the company certificate authority (`GIT_SSL_CAINFO`, `GIT_SSL_CAPATH`), `GIT_HTTP_PROXY_AUTHMETHOD`, the commit identity, and variables that run nothing and point nowhere (`GIT_ALLOW_PROTOCOL` without `ext`, `GIT_PROTOCOL_FROM_USER`, `GIT_CEILING_DIRECTORIES`, `GIT_NO_LAZY_FETCH`, `GIT_LFS_SKIP_SMUDGE`, `GIT_TERMINAL_PROMPT`). `GIT_SSH`, `GIT_SSH_COMMAND`, `GIT_PROXY_COMMAND`, the client certificate and `GIT_EXEC_PATH` reach only the runner's own git calls. Put other git settings in a config file, not in `GIT_CONFIG_PARAMETERS` or `GIT_CONFIG_COUNT`. `GIT_ALLOW_PROTOCOL` replaces every `protocol.*.allow` setting and must name `file` (for example `https:ssh:file`): the runner clones the source checkout over `file`. At start the runner prints `[warn]` lines with the names of the `GIT_*` variables it drops, of `GIT_*` lines in `runner.env` (they reach no git call), and when the file transport is refused. The list and the reasons are in [Environment of commands](../architecture/environment.md#git).
- The runner's own `gh` calls keep only the login variables of its environment (`GH_TOKEN`, `GITHUB_TOKEN`, `GH_ENTERPRISE_TOKEN`, `GITHUB_ENTERPRISE_TOKEN`, `GH_CONFIG_DIR`) and `GH_TELEMETRY` unless it is `log`. `GH_HOST`, `GH_REPO`, `GH_DEBUG`, `GH_PAGER` and the other `GH_*` variables are dropped and named in a `[warn]` line at start; the runner sets `GH_HOST` itself from the forge host. `DEBUG`, `PAGER`, `BROWSER`, `EDITOR`, `VISUAL`, `CLICOLOR_FORCE` and `GLAMOUR_STYLE` are dropped for `gh` calls only. A token goes into the environment of the runner, not into `runner.env` (lines there do not reach `gh`).

The full lists, with the reason for each variable, are in [Environment of commands](../architecture/environment.md). `BRT_SETUP_ENV` passes extra variables to setup steps only; see [configuration.md](configuration.md#sandbox).
