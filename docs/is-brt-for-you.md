# Is BRT for you?

> I can start many coding agents, but then I have to read and test everything they did before I know what is safe to merge.

BRT Orchestrator (short: BRT) makes this work smaller. It does not remove it. You give it an issue or a prompt, and a Claude agent works on it in its own clone on one of your machines. For a ticket, your tests and linters run before and after the change, and a model reviews it. Then you read one evaluation, with the change, the results and the cost estimate, and you approve it, ask for changes or discard it.

**It is for** software engineers, from one person to a whole team, who already use Claude Code and have tests they trust. One person needs a Linux machine with Docker, a Claude Code login, a GitHub login and a repo with a test command. To only try it, a [typed task](guides/typed-task.md) on the sample repo needs no GitHub login. The Docker worker has Node.js and Python: for Go, Rust, Java, PHP, Ruby or C you set [one line](guides/docker.md#tools-of-your-repos) and build it again. A team also needs a server behind TLS, a login for each person, and an agreement on who looks at the runs that wait.

**It is not for you, today, if** you:

- have no tests;
- need models other than Claude ([Grok Build and opencode](guides/coding-agents.md) are an experiment, for typed tasks only), or a worker that runs directly on macOS or Windows, without Docker;
- need roles, company sign-in or a hosted service;
- need tickets or merge requests on GitLab. They are not ready: they were never tried on a real GitLab. A [typed task](guides/typed-task.md) works on a repo from GitLab, another git host or a folder of your computer: you take the change home as a file. Jira tickets work with code on GitHub, tested on Jira Cloud.

**What we promise**

- In a ticket run, BRT pushes nothing before you ask for it and opens no pull request before your approval, unless you switched on automatic delivery.
- What is delivered is the version that was checked. BRT never force-pushes and never pushes to a default branch.
- Each run works in its own clone. BRT does not change your own checkout.

**What we do not promise**

- **Correct code.** Passing tests prove only what the tests test. A repo without checks is not tested at all, and BRT says so.
- **Stability.** This is a beta, version 0.2.0. An upgrade can need manual steps.
- **Safe automatic delivery.** It is experimental and off by default: BRT only records what it would have done. Switched on, it merges without a person.
- **Complete isolation.** The [security page](reference/security.md) lists open points. For example, the server trusts what a worker reports, and code under test can reach the public internet.
- **Other systems.** BRT is made for Linux on amd64. Docker Desktop on a Mac with Apple Silicon and on Windows 11 is experimental: [what was tried](guides/docker.md#docker-desktop-on-a-mac-or-on-windows).
- **Exact cost.** Amounts are estimates, not a bill.

[How BRT compares with other tools](comparison.md), also when the answer is another tool. What we want to build next is in the [roadmap](roadmap.md).
