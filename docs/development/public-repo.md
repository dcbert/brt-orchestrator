# CI and settings of the public repository

Who may run what on which machine, and what a person has to set by hand on the first day of the public repository. The workflow files are in [`.github/workflows`](../../.github/workflows/ci.yml).

## Which machine runs a job

A pull request can change every file, also the workflows, and a job runs the code of the pull request. So a stranger must never reach a machine of a maintainer. GitHub's page [Secure use](https://docs.github.com/en/actions/reference/security/secure-use) says that self-hosted runners should almost never be used for public repositories.

Two locks do this:

1. **No machine is registered in the public repository.** This is the lock that counts. A pull request can write `runs-on: self-hosted` into its own copy of a workflow, and no file can prevent that. Without a registered machine such a job waits and nothing runs it.
2. **The workflows ask for a machine of GitHub.** Every `runs-on` is `ubuntu-26.04`, written as a plain name. No expression and no variable decides.

`packages/testkit/src/workflows.test.ts` checks this, the rights below and the pinned actions.

## What a job may do

- No job has a right by default; each one names its own. That is reading the code, writing packages for the push of the images, and publishing the website.
- A pull request of a fork gets no secret, and its token can only read ([GitHub's page](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows)). `pull_request_target` and `workflow_run` are not used, because they run with rights.
- The actions are GitHub's own and named by their full commit. For an update, take the commit of the new version and change the version in the comment behind it.
- No job uses the cache of Actions, so nothing of one run gets into another.
- Only a push to `main`, or a person who starts `docs` on `main`, publishes the website. The job that publishes does not run the build, and it is skipped while the repository is private.
- Only a person starts `release-images`, and it pushes only when that person switches `push` on. No merge and no tag publishes an image.

## The machine of GitHub

The jobs ask for `ubuntu-26.04` and not for `ubuntu-latest`, which moves to a new Ubuntu by itself. Ubuntu 24.04 is not enough for the tests of the sandbox: its bubblewrap is older than `--overlay-src`.

| Subject | On the machine | What the jobs do |
|---|---|---|
| Size in a public repository | 4 processors, 16 GB of memory, 14 GB of disk ([list](https://docs.github.com/en/actions/reference/runners/github-hosted-runners)); a private repository gets 2 and 8 GB | `check` may take 45 minutes and `runner-image` 40 |
| Price | [Nothing](https://docs.github.com/en/billing/concepts/product-billing/github-actions) for a public repository | |
| Node 26.15.1 | Not installed ([content](https://github.com/actions/runner-images/blob/main/images/ubuntu/Ubuntu2604-Readme.md)) | `setup-node` downloads it |
| git | 2.56 | `scripts/ci-debian-git.sh` runs the tests with 2.47.3, the version of the worker image |
| bubblewrap, socat | Not installed | `scripts/ci-hosted-sandbox.sh` installs them for `check` and switches two AppArmor rules of Ubuntu off, only on a machine of GitHub |
| Docker, Compose, Buildx | Installed | `runner-image` uses them, with the rules of Ubuntu switched on and `deploy/brt-runner.apparmor` loaded |
| Browser | Installed | Not needed: no test of CI opens one |

## By hand on the first day

The names are those of GitHub's pages in December 2026.

**Before the repository is public**

1. **Settings, Actions, Runners: the list is empty.** `gh api repos/<owner>/<repo>/actions/runners --jq .total_count` prints `0`. Do not run `config.sh` on a machine of your own with the address of this repository. When the new repository has the name of an old one, look twice: the address is the same.
2. **Settings, Actions, General:**
   - Allow only actions of the owner of the repository and "Allow actions created by GitHub", and switch on "Require actions to be pinned to a full-length commit SHA".
   - "Require approval for all external contributors". Read the changes in `.github/`, `scripts/` and `package.json` before you approve a run.
   - Workflow permissions: read only. "Allow GitHub Actions to create and approve pull requests" is off.
3. **Settings, Secrets and variables, Actions:** both lists are empty.

**As soon as it is public**

4. **Settings, Rules, Rulesets:** a new branch ruleset for the default branch, active, with an empty bypass list:
   - "Require a pull request before merging". With one maintainer the number of approvals is 0, because nobody can approve an own pull request.
   - "Require status checks to pass before merging": `check`, `runner-image` and `build`. They can be chosen after their first run. Not `deploy`: it does not run for a pull request.
   - "Restrict deletions" and "Block force pushes".
5. **Settings, Advanced Security:** enable "Private vulnerability reporting"; the link in [SECURITY.md](../../SECURITY.md) works only then. Enable "Secret Protection" with push protection, and the alerts of Dependabot.
6. **Settings, Pages:** choose "GitHub Actions" as the source. Then start the workflow `docs` by hand on `main` (`gh workflow run docs.yml --ref main`). Before this setting the job `deploy` fails.
7. **Try it as a stranger:** open a pull request from a fork of another account. Its run must wait for your approval, and its jobs must say `ubuntu-26.04` under "Set up job".
