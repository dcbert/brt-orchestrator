# Start a new application

You have an idea and no repo yet. One command on the worker makes a local repo with a small starter, a first commit and gates that pass. Then you make the project on the forge yourself, and start the first ticket run.

BRT never makes the project on the forge and never pushes the first commit. You do both, with your own login.

## Before you start

- A worker with a workspace folder: `agent-docs/workflow.env` with `DEFAULT_BRANCH`, `FORGE` and `FORGE_HOST` ([Workspace kit files](../reference/workspace-kit.md#agent-docsworkflowenv)).
- A git identity (`user.name` and `user.email`) for the user of the runner. An identity that comes only from an `includeIf` section for a folder is not seen; give `GIT_AUTHOR_NAME`, `GIT_AUTHOR_EMAIL`, `GIT_COMMITTER_NAME` and `GIT_COMMITTER_EMAIL` in the environment of the command then.
- The tools of the starter, for its gates. For `java-gradle`, `gradle` must be on the `PATH` when you run the command: BRT ships no binary file, so the installed Gradle writes the wrapper.

## Let the page write the command

On the **New run** page, press **New application** under the repository. Fill in:

| Field | Meaning |
|---|---|
| Forge of the worker | `FORGE` in the `workflow.env` of the worker. It decides which projects are possible and the command that makes the project |
| Alias | The name of the repo in BRT and the name of its folder: small letters, digits and `-`, at most 100, and the first one is not `-`. This is the rule of the workspace kit |
| Project on the forge | `owner/name` on GitHub; on GitLab also `group/subgroup/name` |
| Machine | The worker where you will run the command |
| Starter | What the application is built with |

**Tickets and merge requests on GitLab are not ready: they were never tried on a real GitLab.** This page can make a project on GitLab; a ticket run for it was never tried. See [gitlab-jira.md](gitlab-jira.md).

The page shows the command and each step after it, with a copy button. A wrong alias or project shows its reason and no command. The page sends nothing to the server or to the worker, and it keeps nothing: a closed dialog loses what you typed. When the machine reports the repo, its gates and the result of the gates check, the dialog says so at that step.

## Run the command

On the worker, in the checkout of the runner, as the user of the runner and with its environment (for the systemd unit: `BRT_ENV_FILE=~/.config/brt/runner.env`):

```bash
node packages/runner/src/main.ts new-repo shop --project example/shop --template go
```

Without `--template` it lists the starters and writes nothing:

| Starter | For |
|---|---|
| `node-npm` | Node.js with npm and a lockfile |
| `python-pytest` | Python with pytest |
| `go` | Go modules |
| `rust` | Rust with Cargo |
| `java-maven` | Java with Maven |
| `java-gradle` | Java with the Gradle wrapper |

The command:

1. checks everything first. When it refuses, nothing was written;
2. makes the folder `shop` in the workspace folder (`WORKSPACE_ROOT` of `workflow.env`) with the starter: one source file and one test. The package in it is called `sample`; rename it in your first ticket;
3. makes the repo with the default branch of `workflow.env` and **one local commit**, `feat: start from the go starter`;
4. adds the entry of `shop` to `agent-docs/gates.json`, from the [gate template](gates-from-a-template.md) with the same name;
5. prints the steps that are left.

It makes no remote, pushes nothing, calls no forge, does not change `workflow.env`, and deletes nothing.

## Do the steps that are left

The command prints each step with its exact text.

1. **Make the private project and push.** For GitHub this is one `gh repo create` with `--private` and `--push`. For GitLab it is `glab repo create`, then `git remote add origin` with the https address, and `git push`. If you use ssh, change that address. An old `glab` can ask to make a local project directory: answer no. The groups of the project must exist. The printed `gh` and `glab` commands were never run against a real forge, only checked against the source of the tools: read them before you run them.
2. **Add the line to `REPOS`** in `agent-docs/workflow.env`, for example `"shop|shop|example/shop"`. When the worker takes its repos from `BRT_REPOS`, the command also prints the entry for that variable. In the Docker install there is no editor, and the command prints what to run: `docker compose run --rm --no-deps worker setup owner/name` on the host, which finds the new folder and adds the line. It works for a GitHub project whose name gives the alias (lower case, `-` for other characters); in the other cases it prints a command for the worker shell that adds the line.
3. **Start the runner again.** It reads its repos at its start.
4. **Run `doctor shop`.** It runs the setup and the gates on a new clone, as the baseline of a run does.

Then write the first issue in the project and start a [ticket run](ticket-runs.md). The starter commit is the baseline, so the first run has real gates.

With the workspace kit, run `agent-docs/hooks/install-hooks.sh` after step 2 to give the new repo the commit hook of the kit.

## Hooks and the first commit

The first commit is made with your own git configuration and your own hooks. BRT never goes around a hook.

The commit hook of the workspace kit does not refuse this commit. `install-hooks.sh` puts it only into the repos of `REPOS`, so a new repo normally does not have it yet. When your git sets it for every repo (`core.hooksPath` or `init.templateDir`), it runs, and it accepts the title: the type is `feat`, and a branch without a ticket needs no ticket in the title. A kit with other `COMMIT_TYPES`, without `feat`, does refuse it.

## When the command refuses

| Message | What to do |
|---|---|
| `... exists already` | There is a file, a folder or a link with that name. Choose another alias, or move it yourself |
| `this worker knows a repo "..." already`, `has an entry for "..." already` | The alias is in `REPOS`, `BRT_REPOS` or `gates.json`. Choose another alias |
| `... is the path of the repo "..."` | Another alias in `REPOS` or `BRT_REPOS` has that folder, also when its checkout is missing. Choose another alias |
| `the project ... is the repo "..." of workflow.env already` | Two repos cannot have the same project |
| `cannot be the alias`, `cannot be the project` | The message has the rule |
| `git has no identity for the first commit` | Set `user.name` and `user.email` |
| `gates.json is not valid` | Correct the file first. It also stops the ticket runs of the other repos |
| `needs gradle on the PATH` | Install Gradle, or choose another starter |
| `the workspace folder is inside the git repo ...` | The new repo would be a repo in a repo. Use a workspace folder outside it |

## When the command stops half way

A hook, a signing key, a full disk or `gradle` can stop the command after the first write. It then says `stopped half way`, with the reason and what it left: a folder without a commit, or a repo with its commit and no gates entry. It never removes anything. Look at the folder, remove it yourself, and run the command again.

## In the runner image

The starters are in the [runner image](runner-image.md), and `new-repo` is a command of it like `doctor`. The paths that it prints are paths in the container. The image has no `gh`, no `glab` and no `gradle`, so do the first step on the host, in the folder that you mounted.
