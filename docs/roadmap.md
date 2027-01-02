# Roadmap

What we want to build after version 0.2.0. **This is a direction, not a promise:** there are no dates, and the order can change with what users report. What BRT cannot do today is in [Is BRT for you?](is-brt-for-you.md).

## Next

| Feature | Why |
|---|---|
| **A notice when an agent works very long** | An agent can work for hours in one turn, and today you see it only when you look at the run. BRT should tell you, and you decide whether it goes on. |
| **Tickets and merge requests on GitLab** | The code is there, but it was never tried on a real GitLab. It needs that test, and the fixes that come out of it. Today a [typed task](guides/typed-task.md) works on a repo from GitLab. |
| **Ready-made images, also for arm64** | Today Docker builds both images on your machine, and on arm64 the install was tried only on a Mac with Docker Desktop. |

## Later

| Feature | Why |
|---|---|
| **More from other coding agents** | A first version is there: Grok Build and opencode can do [typed tasks](guides/coding-agents.md), as an experiment. Next are the other kinds of runs, such as tickets, and more agents. Each one needs its own work on the sandbox, the permissions and the cost estimate. |
| **More places for tickets** | BRT takes tickets from GitHub and Jira. Candidates are Linear, Azure DevOps, and Gitea or Forgejo. |
| **Tighter isolation** | Code under test can reach the public internet. You should be able to say which addresses a repo needs and close the rest. The [security page](reference/security.md) lists the other open points. |
| **Roles and company sign-in** | Every person with a login can do the same today. A team needs to say who may approve, and to use the accounts it already has. |

## Exploring

We do not know yet whether or how we will do these.

- **Automatic delivery that is no longer experimental.** It needs a long trial on real repos first. Until then it stays off by default: [Automatic delivery](guides/automatic-delivery.md).
- **Workers on macOS without Docker.** The sandbox uses tools that exist only on Linux, so macOS needs another solution. With Docker Desktop the worker runs in a Linux container: [what was tried](guides/docker.md#docker-desktop-on-a-mac-or-on-windows).

## Not planned

- **A hosted service.** BRT runs on your own machines.

## Have a say

Do you miss something, or is one of these important for you? Open an issue with the form [I tried BRT](https://github.com/dcbert/brt-orchestrator/issues/new/choose) and tell us what you want to do. This helps us to choose the order.
