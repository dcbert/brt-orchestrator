# How BRT compares

BRT is one of many ways to let agents work on code. This page helps you choose, also when the answer is another tool.

All facts about other tools come from their own official pages, **read on 27 December 2026**. These tools change fast, so follow the links. "Not found" means that we did not find it in the official docs. It does not mean that the tool cannot do it.

## Which one fits

| You want | Look at |
|---|---|
| The least to install, for work in a terminal or in Anthropic's cloud | Claude Code alone |
| Agents inside GitHub, with nothing to run yourself | GitHub Copilot |
| Agents inside GitLab, also on your own GitLab server | GitLab Duo Agent Platform |
| Many kinds of agents and models, macOS or Windows | OpenHands |
| A self-hosted system with many agents, many triggers, roles and phone apps | Optio |
| A few agents side by side in one terminal, with almost no setup | Claude Squad |
| Your own tests run before a pull request exists, compared with the state before the change, and one decision at the end | BRT |

## Where the code runs, and who checks it

| Tool | Where the agents run | Who checks the result |
|---|---|---|
| **BRT** (beta) | On your Linux machines. The server, the queue and the history are yours too. Prompts and the code an agent reads go to the model provider | In a ticket run your commands run on the base commit and on the change. Code compares the results. A model reviews, then a person decides, unless you switched on automatic delivery (experimental). A repo without commands is not tested. A prompt run has no checks |
| **Claude Code** | On your machine, or in [cloud sessions](https://code.claude.com/docs/en/claude-code-on-the-web) at Anthropic. Team and Enterprise can use [their own runners](https://code.claude.com/docs/en/self-hosted-environments) (public beta); the queue and the stored conversation stay at Anthropic | You, and the CI of your repo. Claude can review the change [locally](https://code.claude.com/docs/en/code-review-local) or [on the pull request](https://code.claude.com/docs/en/code-review) (Team and Enterprise), and [react to failed CI and review comments](https://code.claude.com/docs/en/claude-code-on-the-web#auto-fix-pull-requests). A comparison with the state before the change: not found |
| **GitHub Copilot** | In a [GitHub sandbox or on GitHub Actions](https://docs.github.com/en/copilot/concepts/copilot-surfaces/copilot-on-github), also on [your own Actions runners](https://docs.github.com/en/copilot/how-tos/copilot-on-github/customize-copilot/customize-cloud-agent/customize-the-agent-environment) (Ubuntu x64 or Windows) | The agent can run tests and linters. By default there are also [security checks and a Copilot code review](https://docs.github.com/en/copilot/concepts/security-governance-and-network-settings/risks-and-mitigations). A person reviews and merges |
| **GitLab Duo Agent Platform** | In [GitLab CI/CD](https://docs.gitlab.com/user/duo_agent_platform/flows/execution/), on GitLab's runners or yours | The agent can [run tests when you configure its environment](https://docs.gitlab.com/user/project/merge_requests/developer/). It opens a draft merge request, which you review. Separate flows can [review the merge request](https://docs.gitlab.com/user/duo_agent_platform/flows/foundational_flows/code_review/) and [fix a failed pipeline](https://docs.gitlab.com/user/duo_agent_platform/) |
| **OpenHands** Agent Canvas | On [your laptop, a server, or their cloud](https://github.com/OpenHands/OpenHands) | In [issue to pull request](https://docs.openhands.dev/openhands/usage/agent-canvas/prebuilt/issue-to-pr), the agent runs tests and then opens the pull request. You can add a [separate reviewer agent that runs the tests again, and a step without an agent that merges only when the checks pass](https://docs.openhands.dev/openhands/usage/use-cases/software-factory) |
| **Optio** | In [your Kubernetes cluster or on paired machines](https://github.com/jonwiggins/optio) | The agent opens a pull request first. Then Optio [follows CI, can start a review and can send failures back](https://github.com/jonwiggins/optio/blob/main/docs/tasks.md) to the agent. It can merge automatically when you configure that |
| **Claude Squad** | On [your machine](https://github.com/smtg-ai/claude-squad), in tmux sessions with git worktrees | You look at the diff. Automatic checks: not found |

## How many, and with what

| Tool | Agents and machines | Models | Forges and trackers |
|---|---|---|---|
| **BRT** | Several machines, 2 runs at once on each by default; you can change it | Claude, through Claude Code. [Grok Build and opencode](guides/coding-agents.md) for typed tasks, as an experiment | GitHub, with GitHub Issues or Jira Cloud tickets. On other git hosts, GitLab too, only [typed tasks](guides/typed-task.md), whose change you take home as a file. Tickets and merge requests on GitLab are not ready: they were never tried on a real GitLab |
| **Claude Code** | Many sessions on your machine with [agent view](https://code.claude.com/docs/en/agent-view) (research preview), or in the cloud. All share your usage limits | Claude | Local work: any git repo. Cloud: [cloning at Anthropic and opening pull requests need GitHub](https://code.claude.com/docs/en/claude-code-on-the-web) |
| **GitHub Copilot** | Several sessions at once; a maximum: not found. A session on GitHub Actions [stops after 59 minutes](https://docs.github.com/en/copilot/concepts/copilot-surfaces/copilot-on-github) | Several. [Claude and Codex agents](https://docs.github.com/en/copilot/concepts/agent-capabilities/about-agents/about-third-party-coding-agents) are in public preview | [Only repos on GitHub](https://docs.github.com/en/copilot/concepts/copilot-surfaces/copilot-on-github). GitHub Issues, and [Jira Cloud](https://docs.github.com/en/copilot/how-tos/copilot-integrations/integrate-cloud-agent-with-jira) |
| **GitLab Duo** | A limit for parallel flows: not found | [A default Claude model](https://docs.gitlab.com/user/duo_agent_platform/model_selection/); others can be chosen for some features. [Self-hosted models](https://docs.gitlab.com/user/duo_agent_platform/) are possible | GitLab and its issues. [Jira Cloud through a custom agent](https://about.gitlab.com/blog/jira-ticket-to-gitlab-mr-with-duo-agent-platform/); its Jira connection is an experiment. Other forges: not found |
| **OpenHands** | Several per machine, and [several backends](https://docs.openhands.dev/openhands/usage/agent-canvas/backends) that you switch between | [Any LLM, and other agents](https://github.com/OpenHands/OpenHands) such as Claude Code and Codex | [GitHub, GitLab and Bitbucket; Jira and Linear](https://docs.openhands.dev/openhands/usage/agent-canvas/prebuilt/issue-to-pr) |
| **Optio** | Many per cluster, and several paired machines | [Eight agent tools](https://github.com/jonwiggins/optio), among them Claude Code, Codex, Copilot and Gemini | [GitHub, GitLab and AWS CodeCommit; Jira and Linear as triggers](https://github.com/jonwiggins/optio) |
| **Claude Squad** | Several on one machine. Several machines: not found | [Claude Code, Codex, Gemini, Aider](https://github.com/smtg-ai/claude-squad) | Pushes a branch to GitHub. Trackers: not found |

## Price, and what you must do

You pay the model provider for BRT, OpenHands with your own key, Optio and Claude Squad.

| Tool | Licence and price | What a person must do |
|---|---|---|
| **BRT** | [Apache-2.0](../LICENSE). No paid plan today | Install a server and a worker, write the check commands, decide on each ticket run |
| **Claude Code** | [Anthropic's terms](https://code.claude.com/docs/en/legal-and-compliance). In [all paid plans; Pro is $20 a month, billed monthly](https://claude.com/pricing) | Start the tasks and review the changes |
| **GitHub Copilot** | Commercial. [Free plan with limits, paid from $10 a month](https://docs.github.com/en/copilot/get-started/plans). Agents use AI credits and Actions minutes | Assign an issue or write a prompt, review, merge |
| **GitLab Duo** | Commercial, [paid with GitLab Credits](https://docs.gitlab.com/subscriptions/gitlab_credits/) | Switch it on, configure the runner, assign an issue, review, merge |
| **OpenHands** | [MIT](https://github.com/OpenHands/OpenHands/blob/main/LICENSE) for Agent Canvas. [Teams $500 a month for 10 users; Enterprise on request](https://www.openhands.dev/pricing) | Install it, choose a model, secure the machine, review |
| **Optio** | [MIT](https://github.com/jonwiggins/optio) | Run Kubernetes, connect accounts, set the review and merge rules |
| **Claude Squad** | [AGPL-3.0](https://github.com/smtg-ai/claude-squad/blob/main/LICENSE.md) | Install tmux and `gh`, start each agent, review each diff |

## Where another tool is the better choice

- **Claude Code alone**, when you work in a terminal or in its cloud and check the changes yourself. BRT uses Claude Code on its workers, so you lose nothing if you start there. Its cloud sessions also go on when your own machine is off.
- **GitHub Copilot**, when everything is on GitHub and you do not want to run a server. It also has Windows environments and a Jira integration.
- **GitLab Duo**, when your code is on GitLab and you want its issues and merge requests. In BRT these are not ready: they were never tried on a real GitLab. A typed task works there, and you take the change home as a file.
- **OpenHands**, when you want to choose the model or the agent, or need macOS or Windows. Its paid plans have roles and company sign-in.
- **Optio**, when you already run Kubernetes, need roles for people, or want many kinds of triggers, such as PagerDuty or Slack.
- **Claude Squad**, when you want something small in a terminal and check the changes yourself.

Claude Code in the cloud ([research preview](https://code.claude.com/docs/en/routines)), [GitHub Copilot](https://docs.github.com/en/copilot/concepts/copilot-surfaces/copilot-on-github), [GitLab Duo](https://docs.gitlab.com/user/duo_agent_platform/automations/), [OpenHands](https://docs.openhands.dev/openhands/usage/automations/event-automations) and Optio can all start work on a schedule or an event.

Two other projects are also close to BRT. [claude-coordinator](https://pypi.org/project/claude-coordinator/) runs Claude Code workers on several machines with a test step before the review. [ProPR](https://github.com/integry/propr) turns GitHub issues into pull requests on your own server, and can review and repair them.

A strict CI with branch protection gives you part of what BRT does, with any of these tools: a change with failed checks cannot be merged. With BRT the checks run earlier, before a pull request exists.

## What BRT cannot do

- Use models other than Claude for all its work. [Grok Build and opencode](guides/coding-agents.md) are an experiment, for typed tasks only.
- Run directly on macOS or Windows. Docker Desktop is [experimental](guides/docker.md#docker-desktop-on-a-mac-or-on-windows).
- Give people different rights: every login can do everything. There is no company sign-in.
- Start work at the moment something happens, such as a failed CI job. A schedule can look for new GitHub issues with a label at set times.
- Check a pull request that somebody else made.
- Show the running application before you approve.
- Replace your review. See the [security model](reference/security.md) for what the sandbox leaves open.

---

Product names and trademarks belong to their owners. BRT Orchestrator is an independent project. It is not made, approved or supported by any company named here. Is something wrong or old? Please open an issue with a link to the official page.
