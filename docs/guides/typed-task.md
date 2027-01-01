# Try a ticket run without a GitHub login

A typed task is a ticket run whose task you write yourself. No issue tracker and no forge is called, and nothing is pushed. You see the same run: the gates before and after, the review and the evaluation. After you approve, you take the change home as one file.

You need a running BRT and a worker with a login of the coding agent, Claude Code unless you choose another one. A GitHub login is not needed.

## Add the sample repo

BRT brings a small project, `brt-sample`, with tests, gates and no dependencies. With Docker:

```sh
docker compose run --rm --no-deps worker setup sample
docker compose restart worker
```

The setup step also offers it when you give no repository. It needs the git name and e-mail that the step asks for first. A repository of yours that is named `brt-sample` is left alone, and the step says so. The sample has no `origin` remote: it takes typed tasks and prompt runs. Without Docker, on the worker, run this in the checkout of BRT. `~/workspace` stands for your [workspace folder](quick-start.md#with-node-and-systemd), the `WORKSPACE_ROOT` of `workflow.env`:

```sh
node packages/runner/src/main.ts sample-repo ~/workspace
```

It makes the folder `brt-sample` there and adds its gates. Then add this line to `REPOS` of `~/workspace/agent-docs/workflow.env` and restart the runner:

```sh
  "brt-sample|brt-sample|local/brt-sample"
```

You can type a task for every repository of the worker: one of GitHub, of GitLab or another git host, or a folder of your computer ([how to add one](docker.md#a-repo-that-is-not-on-github)). The run then starts from the default branch as the worker has it: nothing is fetched. The page of the run names the commit and its date. For a newer start, update the copy on the worker and start a new run. For a folder of your computer, run its setup command again. For a repository with an address:

```sh
# Docker, in the folder of BRT
docker compose exec worker git -C /var/lib/brt/workspace/<folder> fetch
# Worker without Docker, as its user
git -C <workspace>/<folder> fetch
```

## Start the run

1. Open **New run** and keep the kind **Ticket**.
2. Pick the repository, for example `brt-sample`.
3. Under **Task**, choose **Type the task**. The form starts there when no worker can read an issue of the repository. Write a title and, if you want, a text. For `brt-sample` the form has two example tasks.
4. When a worker has another coding agent than Claude, the field **Agent** is under the repository. Leave it on the default, or choose the agent of this run. With another agent, the cost limit is checked after each turn, so a turn can go above it, and a model of a preset is not used.
5. Press **Start run**.

You can write the task in your language: the texts that the agent writes for you are then in it too. The commit title is in English. BRT asks the agent for an English title and refuses one that is clearly in another language, but a title with only the letters a to z, or with one word such as "für", is not found: read it before you approve. The title of the task names the run and the branch, and also the commit when the agent gave no usable title. BRT treats the title and the text as it treats the text of an issue: it gives them to the agent as data, and it removes what looks like a credential before it stores them.

## Start it from Claude Code

A Claude Code session with an MCP token that may start runs can start a typed task too: see [Ask BRT from Claude Code](claude-code.md#start-a-run). The session writes the title and the text. The run page says "through MCP". You approve the change and download it on the page, as for a task that you typed.

## Approve and keep

The evaluation is the same as for any ticket run. See [Evaluate a run](evaluate-a-run.md). The button is **Approve and keep**: BRT makes one commit from exactly the change that you saw and writes it as a file. No branch of your repository changes, and nothing is pushed. A typed task is never approved or delivered automatically.

## Take the change home

The page of the run has **Download the change**. The file is a patch that git made. The page also shows the commands to apply it, and says on which computer each one runs. In your own copy of the repository:

```sh
git switch -c <branch> <base commit>
git am --keep-cr --whitespace=nowarn <file>
```

`--keep-cr` and `--whitespace=nowarn` keep every byte: without them git can change line ends or spaces, and you would get something else than what you approved.

The sample repo exists only on the worker. The commands of the page copy it out and apply the change in one place, on the computer of the worker, so you do not need the downloaded file. With Docker, in the folder of BRT:

```sh
docker compose cp worker:/var/lib/brt/workspace/brt-sample ./brt-sample
git -C ./brt-sample switch -c <branch> <base commit>
docker compose exec -T worker cat /var/lib/brt/.local/share/brt/kept/<run id>.patch | git -C ./brt-sample am --keep-cr --whitespace=nowarn
```

The page shows other commands for a worker of `deploy/docker-compose.runner.yml`, for a worker in another container, and for a worker without Docker. The folder must not exist before the first command.

When you work on another computer, get the folder from there after these commands: `git clone user@server:path/to/brt-sample`.

`git am` stops with "Committer identity unknown" when git does not know your name. Set it once in that folder, then run the `git am` command again:

```sh
git -C ./brt-sample config user.name "Your Name"
git -C ./brt-sample config user.email "you@example.com"
```

A download can take some minutes over a slow link to the worker.

### The sample repo on Windows

With Docker Desktop on Windows, the first command of the page stops with "A required privilege is not held by the client": the copy has a symbolic link, and Windows does not let a normal user make one. Delete the half copy `brt-sample`. Then take the repo out as one file, in the folder of BRT:

```sh
docker compose exec worker git -C /var/lib/brt/workspace/brt-sample bundle create /var/lib/brt/brt-sample.bundle main
docker compose cp worker:/var/lib/brt/brt-sample.bundle ../brt-sample.bundle
cd ..
git clone -b main brt-sample.bundle brt-sample
cd brt-sample
git switch -c <branch> <base commit>
git am --keep-cr --whitespace=nowarn <full path of the downloaded file>
```

This was tested in PowerShell. In Git Bash, put `MSYS_NO_PATHCONV=1` before the two `docker` commands: without it, Git Bash changes the paths of the container.

The file is at most 8 MiB. A larger change cannot be kept: discard the run and make the task smaller.

## How long the file is kept

The page of the run shows a date, 90 days after you approved. The worker removes the file about a day after the date. After it, the page says that the file may be removed, and you can still try to download it. Set `BRT_KEPT_CHANGE_DAYS` on the worker for another number of days, or to `off` to remove nothing: in the runner's env file, or with Docker under `environment` of `worker` in `compose.yaml`.

- A file keeps the date it got. A new value of the variable counts for later files.
- The worker looks when it starts and then every hour. It removes a file when it still finds it past its date 24 hours after it first did.
- A file that an older version of BRT kept has no date on the page. Its 90 days start when the updated worker starts for the first time.
- A file that was kept while the variable was `off` gets its date when the variable is on again. The page does not show that date.
- While the variable is `off`, nothing is removed, also not a file that has a date.
- When the worker does not find the file, the page says so after you try to download it. Before the date, this can mean that the worker was started with another state folder.
- A run cannot be deleted, so there is no other moment at which BRT removes a file.

## What a typed task does not do

- No pull request, no state of checks, no merge and no revert.
- No **Push the branch to test it**.
- No follow-up run. A next run starts from the default branch, not from the change you kept.
- No whole workspace: a typed task is for one repository.
