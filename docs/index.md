---
layout: landing
pageClass: ld
title: "BRT Orchestrator: approve what the agent decided"
titleTemplate: false
sidebar: false
hero:
  text: "The agent says it is done. What did it decide without you?"
  tagline: "AI agents on your issues and tickets: your tests check, you approve."
  # Every page of the docs that the start page links to.
  actions:
    - text: Quick start
      link: /guides/quick-start
    - text: Documentation
      link: /overview
    - text: Is BRT for you?
      link: /is-brt-for-you
    - text: Evaluate a run
      link: /guides/evaluate-a-run
    - text: A harder example
      link: /examples/retry-failed-payments
    - text: Approve a plan first
      link: /guides/plan-first
    - text: Automatic delivery
      link: /guides/automatic-delivery
    - text: Compared with other tools
      link: /comparison
    - text: Security
      link: /reference/security
---

## What leaves your machine?

- **Runs on your machines.** The server with its history, the clone of each run, and your tests.
- **Goes to Anthropic.** Your prompts, the ticket and the code an agent reads.
- **Goes to GitHub.** The branch of a run, after you ask for it or approve it. Never by force, never to the default branch. Automatic delivery, if you switch it on, pushes and merges without asking you. A Jira ticket gets one comment.
- **Still open.** The server trusts what a worker reports, your tests can reach the public internet, and there are no roles. [The full list](reference/security.md)

## Is BRT for you?

**Yes, if**

- you use Claude Code already, and you trust your tests;
- you have a Linux machine with Docker, and your code is on GitHub. For typed tasks, a repo in a folder or at a public address is enough.

**Not today, if**

- you have no tests;
- you need models other than Claude ([Grok Build and opencode](guides/coding-agents.md) are an experiment), or tickets and merge requests on GitLab;
- you need more than a trial on a Mac or on Windows: [Docker Desktop is experimental](guides/docker.md#docker-desktop-on-a-mac-or-on-windows);
- you need roles, company sign-in or a hosted service.

[The full answer](is-brt-for-you.md), with what BRT promises and what it does not.

## Start with one ticket.

```sh
git clone https://github.com/dcbert/brt-orchestrator
cd brt-orchestrator
deploy/check-host.sh                                  # what this host is missing, with the fix
docker compose run --rm --no-deps worker setup        # git identity, Claude Code and GitHub logins, repos
docker compose up -d --build
docker compose logs orchestrator                      # the login token, at the first start
```

No GitHub login? [Type the task of this page](guides/typed-task.md) for the sample repo. Your agent may decide something else.

The discount run cost about $0.55 and the payment run $3.51, both estimates. A ticket run on one repo that you start on the page has [a cost limit of $10 by default](guides/quick-start.md#what-a-run-uses).

[Quick start](guides/quick-start.md), [Install with Docker](guides/docker.md)
