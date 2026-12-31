# Set up a Jira or GitLab worker

| Setup | State |
|---|---|
| Jira tickets, code on GitHub | Works. Tested on Jira Cloud with twg 1.6.2: runs by key, the plan step, a schedule by label, the pull request, and the comment on the ticket. |
| A [typed task](typed-task.md) on a repo from GitLab | Works, without a login there: see [What works with GitLab today](#what-works-with-gitlab-today). |
| Tickets and merge requests on GitLab, with or without Jira | **Not ready: it was never tried on a real GitLab.** The commands are tested against recorded and hand-written answers only. See [Code on GitLab](#code-on-gitlab). |

What was not tried with Jira: Jira Server or Data Center, an older twg than 1.6.2 on a real site, a list of more than 100 tickets, `twg` in the runner image, a ticket run over several repos that is named by a key, a real call that ran into the time limit of 60 seconds, and an account that may see a project and may not comment.

## What works with GitLab today

You type the task on the page and take the approved change home as a file. BRT then needs nothing from GitLab but the commits. With Docker:

```sh
docker compose run --rm --no-deps worker setup https://gitlab.com/group/repo
docker compose restart worker
```

For a private repo, clone it on your computer with your own login and give that folder: see [A repo that is not on GitHub](docker.md#a-repo-that-is-not-on-github). Then choose **Type the task** on the New run page, and after the approval apply the file in your own clone, push it and open the merge request yourself.

What does not work: reading an issue of GitLab, pushing, opening a merge request, and reading its pipeline. Tried on 2026-12-28: the setup step with a public repo of gitlab.com. The run itself is tested with a local git server only.

The rest of this page is about tickets.

Do every step as the Unix user that runs the runner: your own account for the user service of `install-runner.sh`, or `brt` for the system unit (then prefix each command with `sudo -u brt -H`).

## 1. Tell the runner that the tickets are in Jira

Put this line in the env file of the runner (`BRT_ENV_FILE`; `~/.config/brt/runner.env` for the user service):

```sh
BRT_TRACKER=jira
```

It is a setting of the runner and not of `agent-docs/workflow.env`, because the loader of the workspace kit refuses that whole file when it holds a key that it does not know (`unknown key 'TRACKER'`), and the login of `twg` belongs to the worker too. With a kit that knows `TRACKER`, `TRACKER="jira"` in `workflow.env` alone works as well. When both are set they must be the same: with a contradiction the Fleet page shows the tracker as failed, and the worker takes no ticket runs.

## 2. Install the CLIs where the runner finds them

For Jira install the Atlassian CLI `twg`; the code on GitHub needs `gh`, logged in, as on every worker. The runner calls them from its `PATH`. The user unit gets the `PATH` of the shell that ran `install-runner.sh`; the system unit gets `/usr/local/bin:/usr/bin:/bin`. A CLI in `~/.local/bin` is not found by the system unit: put it in `/usr/local/bin` or change `PATH` in the unit.

## 3. Log in to Jira

```sh
twg login            # opens an OAuth device login: open the link on any machine with a browser
twg whoami           # read-only check
```

The Jira account needs to browse the project and add comments. BRT changes no status and no field of a ticket. twg keeps the login in `auth.conf` of `TWG_CONFIG_DIR`, else `$XDG_CONFIG_HOME/twg`, else `~/.config/twg` (see [Jira tickets](ticket-runs.md#jira-tickets)).

## 4. Set the project in `agent-docs/workflow.env`

```sh
TICKET_KEY="PROJ"    # the key of your Jira project
```

The other lines stay as they are for GitHub (`FORGE="github"`, the projects in `REPOS`). `TICKET_KEY` is the project that schedules search and the preflight looks for. A run that you start by hand can name a ticket of any project that the account sees.

A Jira worker takes no run that names an issue number. Such a run goes to a GitHub worker with the same repo, or waits for one.

The kit accepts a `TICKET_KEY` of capital letters and digits only. Its commit message check also refuses a ticket code with an underscore, so a run for a ticket of a project such as `MY_PROJ` fails at the delivery.

## 5. Check before the first run

This call changes nothing in Jira. It is the call that the runner makes:

```sh
DO_NOT_TRACK=1 twg jira workitem get --id=PROJ-1 -o json --output-summary none --fields=summary,description,labels
```

Restart the runner, open the machine on the Fleet page, press **Show 3 more** under Setup when the preflight is not in view, and then **show all** next to it. The line of the tracker must say that the jira login works and that it sees the project. Then start a ticket run with a key: the title of the ticket shows under the field.

## A Jira worker in Docker

The runner image and the compose worker know GitHub only, and `twg` in them was not tried. What such a worker needs:

1. An image built `FROM` the runner image with `twg` on the `PATH` (see [Language stacks](runner-image.md#language-stacks)).
2. `BRT_TRACKER=jira` in the environment of the worker. With `compose.yaml`, write it in `.env` next to that file.
3. `twg login`, run in the container as its user. The login stays in the home volume.
4. `TICKET_KEY` of the workspace set to your Jira project: the setup step of the worker writes `GH`.

## Code on GitLab

**This is not ready: it was never tried on a real GitLab.** A typed task needs none of it. The output of `glab mr create` and `glab mr update` on a real server is not verified. If a message below names an unknown shape, that is the likely cause; please report it.

The runner refuses the GitHub tracker next to a GitLab forge, so a GitLab worker needs `BRT_TRACKER=jira` and the steps above. Install `glab` too, and log in:

```sh
glab auth login --hostname gitlab.example.com      # the web host of your GitLab
glab auth status --hostname gitlab.example.com     # read-only check
```

- Token: the runner lists, creates and edits merge requests and reads their pipelines. A token with the scope `api` and the role Developer on the projects is enough (`read_api` cannot create a merge request). A project or group access token keeps it to the projects this worker works on.
- glab keeps the token in the OS keyring when one is there, else in `~/.config/glab-cli/config.yml` as plain text. A dedicated user such as `brt` has no desktop session, so expect the file. With the user service and a desktop keyring, the keyring must be open when the runner calls glab.
- A GitLab that speaks only http: `glab config set api_protocol http --host gitlab.example.com`. The runner always names the project as `https://<host>/<project>`; glab then uses the protocol of its config.
- The push is done by git, not by glab. With an ssh origin, the runner's user needs an ssh key with write access to the projects and the host key in its `~/.ssh/known_hosts`: run `ssh -T git@gitlab.example.com` once as that user and accept the key. The runner cannot answer that question itself.

Then name the forge and the projects in `agent-docs/workflow.env`:

```sh
FORGE="gitlab"
FORGE_HOST="gitlab.example.com"                    # the web host of GitLab (host or host:port)
REPOS=(
  "backend|backend|team/platform/backend"          # path under WORKSPACE_ROOT | alias | project on GitLab
)
```

- Each project in `REPOS` is the path of the project on GitLab: `group/name` or `group/subgroup/name`, as in its web address.
- `FORGE_HOST` is the web host, also when the origin is an ssh URL with an alias (`git@gitlab-work:...`) or another ssh host. The kit requires it, so in a kit workspace the runner never takes the host from the origin URL.
- The worker also needs `agent-docs/gates.json` (see [workspace-kit.md](../reference/workspace-kit.md#agent-docsgatesjson)). Restart the runner after a change of `workflow.env`.

A read-only check, outside any git checkout:

```sh
cd "$(mktemp -d)"
GITLAB_HOST=gitlab.example.com glab mr list --repo=https://gitlab.example.com/team/platform/backend --per-page=1 --output=json
```

Known limits: a GitLab under a path prefix is not supported, and neither are merge requests from forks. Both sandboxes hide `~/.config/glab-cli`. They do not hide a glab config folder elsewhere (`GLAB_CONFIG_DIR`, or `glab-cli` under another `XDG_CONFIG_HOME`): keep the runner's glab login in `~/.config/glab-cli`.

## What the first failure messages mean

They appear as the reason of the run, on the run page, or in the runner's log.

| Message | Meaning |
|---|---|
| `BRT runner cannot start: ... unknown key 'TRACKER'` | The kit's loader does not know `TRACKER`. Take the line out of `workflow.env` and use `BRT_TRACKER` (step 1) |
| `BRT_TRACKER must be github or jira (got "...")` | The runner does not start with another value |
| `BRT_TRACKER of the runner is jira, and TRACKER of agent-docs/workflow.env is github: remove one of the two, or give both the same value` | The two settings contradict each other |
| `no machine that can do ticket runs with a ticket key (a Jira worker, BRT_TRACKER=jira) has the repo ...` | No online Jira worker has this repo |
| `the github tracker of this worker reads only issue numbers (for Jira, set BRT_TRACKER=jira in the env file of the runner)` | A run with a key reached a GitHub worker |
| `glab is not installed (glab not found); a worker with FORGE=gitlab needs the GitLab CLI` | `glab` is not on the runner's `PATH` (step 2). Same for `twg is not installed` |
| `glab mr list failed: ... 404 Not Found. GitLab answers 404 when glab has no login for <host> ...` | The most likely first glab failure. Without a login glab sends no token, and GitLab answers 404 for a project it does not show. Causes: no glab login for this host for the runner's user, a token that cannot see the project, or a wrong project path in `REPOS` |
| `glab is not logged in to <host> on this machine: run 'glab auth login' as the runner's user` | No login for that host for the runner's user, or the keyring is closed |
| `twg is not logged in on this machine: run 'twg login' as the runner's user` | No twg login for the runner's user. When the ticket is read, the run stops at prepare with this reason; after a delivery it shows as a failed comment and the delivery stays; run `twg login`, then press **Comment again** on the run page |
| `Jira refused the twg login of this machine: run 'twg login --force' as the runner's user (AUTH_INVALID)` | The login is old or was taken back. Log in again |
| `Jira has no ticket PROJ-9 that the twg login of this machine can see (HTTP 404)` | The ticket is not there, or the account may not see it. Jira gives the same answer for both |
| `the jira login works, but the project PROJ (TICKET_KEY of workflow.env) could not be checked: ...` (Fleet page) | Jira did not answer the check, for example with an error 500 or a limit. The end of the line says why. It says nothing about `TICKET_KEY`; run the preflight again |
| `the jira login works, but it sees no project PROJ (TICKET_KEY of workflow.env) ...` (Fleet page) | `TICKET_KEY` is wrong or the account may not see the project. Schedules find nothing; a run that you start by key works |
| `FORGE_HOST "<value>" is not a host name (host or host:port)` | `FORGE_HOST` holds a scheme or a path. A GitLab under a path prefix (`https://host/gitlab/`) is not supported |
| `forge project "<p>" of repo "<alias>" is not group/name or group/subgroup/name` | The project in `REPOS` is not a GitLab project path |
| `the project <p> starts with a part that glab could read as a host; set FORGE_HOST in workflow.env` | No host is known and the first part of the project has a dot |
| `the GitHub tracker reads issues on GitHub, and FORGE of workflow.env is gitlab: set BRT_TRACKER=jira ...` | A GitLab worker with the GitHub tracker. It is not offered for ticket runs, so a run waits with `machine <id> cannot do ticket runs` |
| `no machine with the repo ... reads issue numbers; <id> is a Jira worker, so start the run with the ticket key, such as PROJ-123` | A run with an issue number, and only Jira workers have the repo |
| `the Jira tracker reads tickets named by a key such as PROJ-123, not the issue number <n>` | A run with an issue number on a Jira worker: start it with the key |
| `twg jira workitem get gave no description field for PROJ-1 (keys of data: ...; keys of data.fields: ...)` | The Jira answer has another shape than expected. The message names keys only, no ticket text |
| `glab mr create printed no URL and no open merge request has the branch: ...` | The create answer of glab was not understood. Look on GitLab: the merge request may exist |
| `<n> merge request(s) have the source branch <branch>, but none of them comes from the branch of <project> itself` | Only merge requests from forks have that branch name. Merge requests from forks are not supported |
| `commit-msg: subject does not match the format` (delivery fails at the commit message check) | The kit's `commit-msg` hook refused the title; check `COMMIT_TYPES` of the kit |
