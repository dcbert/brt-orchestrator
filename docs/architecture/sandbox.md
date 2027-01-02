# Sandbox and policy

Agents write code, and BRT runs that code: when a session tries it, and when the runner runs the gates. This page explains what holds such code back on the worker. What is closed and what stays open is listed row by row in the [Security model](../reference/security.md). The settings are in [Configuration](../reference/configuration.md#sandbox).

## The layers

| Layer | Works on | Needs |
|---|---|---|
| Own Unix user | The whole runner. It has its own Claude login, and a forge login that should reach only the repos it works on | `install-runner.sh --system`, or the runner image |
| Policy | Every tool call of a session | Always on |
| Session sandbox | Shell commands of a session | `bwrap` and `socat` |
| Gate sandbox | Setup steps and gates | `bwrap` |
| Agent sandbox | The whole process of [another coding agent](../guides/coding-agents.md), with its file tools and its own MCP servers | The gate sandbox |
| Guard | The files of a clone that can make the runner or a later session run something | Always on |

`BRT_SANDBOX=require` is the default: the runner does not start when a sandbox cannot work. With `auto` it starts and uses what works. With `off` it uses none. Another coding agent than Claude never starts without its sandbox, whatever the value is. The Fleet page and the evaluation show a missing layer, and a run whose gates ran without the sandbox is never delivered automatically.

**Without the sandboxes the rest is not a boundary.** An agent may edit a build file and then run a gate command. So it can run any code as the Unix user of the runner, and that user can read its own logins. The policy and the short list of variables then only make accidents less likely.

## Policy

A `PreToolUse` hook decides about each tool call. It is a list of what is allowed, so a tool that a newer Claude Code adds is denied until somebody adds it.

- **Files.** A session writes only inside its clone. Links are followed first, one by one. It cannot write `.git`, `.gitmodules`, `.claude`, `.mcp.json`, the copied instruction files, a `CLAUDE.md` in any folder, a file with more than one hard link, or a file that git ignores. The last rule is there because the gates would use such a file and nobody would see it in the diff.
- **No web and no MCP server.** One exception: a ticket session with memory gets the two reading tools of the [shared memory](../reference/memory.md#the-memory-tools).
- **No background work.** A command that outlives its call could change files after a check. A call over its time limit is killed.
- **No worktree and no remote agent.**

A run cannot change its own instructions. So a ticket that asks for a change of `CLAUDE.md` or `.claude` is not a job for a run.

### The read-only shell

Review sessions, planning sessions, verify-only runs, prompt runs, and every session on a worker without the session sandbox may run only commands that read: `pwd`, `ls`, `head`, `tail`, `wc`, `grep`, `rg`, `find`, and `git` with `log`, `show`, `diff`, `status`, `ls-files`, `blame`, `rev-parse`.

The parser ([`read-only-shell.ts`](../../packages/runner/src/session/read-only-shell.ts)) holds a list of options for each command and denies whatever it does not understand: a variable, a substitution, `;`, a redirection to a file, an unknown option. Commands can be joined with `|` and `&&`. Every path is resolved and must stay in the folder of the run. The first prompt tells the session these rules, made from the same lists. **An implement session without the session sandbox may do more:** it may run the exact gate commands of the repo, and some forms of `git add`, `git restore` and `git stash`. No other session may run a gate command: a reviewer reads the change, and the gates run the tests before the review.

Known limits: the check happens before the command, so a link that a gate makes in between is not seen. The shell must be bash.

### The shell of an implement session

With the session sandbox, an implement session may run any command. The sandbox is the boundary then, not the parser.

## Session sandbox

Claude Code's own sandbox, set up by the runner. A command of a session

- has no network, and cannot reach services on the worker,
- sees its own processes only. What it starts with `&` or `nohup` ends with it,
- cannot read the home folder, except tool folders without their logins, and cannot see other runs, the state of the runner or the checkouts of the person,
- can write the clone, except the guarded files, and a home folder of its own,
- can use the git index and `git stash`, but cannot commit, move a branch or change the config.

What it can read: files outside the home folder that the sandbox does not hide, such as `/etc`, and its own environment. **When the login of the runner comes from `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` or `CLAUDE_CODE_OAUTH_TOKEN`, a command can read it.** The runner warns about it at start. A command cannot read a login that is stored in `~/.claude`. The setting of Claude Code that removes these variables opened the sandbox in another place, so BRT does not use it.

**Settings of the repo.** Claude Code runs commands that settings files name, and it runs them outside its sandbox. So for every session the runner

- switches off all hooks, the MCP servers of `.mcp.json`, and the helper programs that a repo can name,
- pins the variables that change the sandbox or the shell,
- does not start a session when the settings of the repo set any variable, a plugin, a marketplace, a status line or another key that BRT could not prove to be off. The error names the file and the key.

An implement session does not load the settings of the runner's user either. So a login through `apiKeyHelper`, or a provider in the `env` block of the user settings, does not work there.

**Home folder.** Setup downloads packages into the cache of the run, and a session needs them. The runner makes a home folder for the session with a copy of what this run downloaded and links to the rest. No gate reads this folder, so an agent cannot put a changed package under a gate. The copy has limits in time and size. What does not fit is a link that can only be read, and the log says so.

## Gate sandbox

Setup and gates run under bubblewrap:

| Part | What the command gets |
|---|---|
| Files | Everything read-only, except the clone and its output folder. `.git` and `.claude` in the clone are read-only too |
| Home folder | Hidden, except the tool caches (`.npm` and `.cache` by default). Each run writes into its own copy of them |
| Processes | Only its own |
| `/tmp` | Private and empty |
| `/run` | Empty, except the program folders of NixOS and, with `BRT_SANDBOX_NET=host`, the files that `/etc/resolv.conf` can point to |
| Network | A namespace of its own. The only way out is the proxy |

- Setup and gates of one run share the copy of the caches. The next run does not see it. `BRT_SANDBOX_CACHE=shared` gives this up.
- When a sandbox closes, Linux can first write unsaved data of the whole disk. A gate does not lose its time limit through this.
- A repo's entry in `gates.json` can open more folders of the home folder (`home_ro`, `home_rw`) and can switch the network of its gates off. It cannot switch on what the worker switched off. The runner refuses known folders with logins and programs. It knows only known names, so **what you open is open to code of an agent**. The evaluation lists what was opened.

### The gate proxy

The proxy runs in the runner ([`gate-net.ts`](../../packages/runner/src/sandbox/gate-net.ts)). A command reaches it through one Unix socket of its run, with `HTTP_PROXY` and `HTTPS_PROXY`. Gradle and Maven get the same in their options.

- It resolves the name itself and connects only to a **public** internet address. It refuses private networks, the range that Tailscale uses, link-local, loopback and reserved addresses, for IPv4, IPv6 and the forms that hide an IPv4 address in an IPv6 one.
- It refuses every address of the worker itself, read from the kernel at each request. When it cannot read them, it refuses everything.
- `BRT_SANDBOX_GATE_ALLOW` opens more: a CIDR, an address, `host:port`, or `15432=10.1.2.3:5432`, which also offers the target on port 15432 inside the sandbox, for a program that knows no proxy. The local port must be from 1024 to 65535.
- **A name in that list never opens the worker itself, a link-local address or a known metadata address of a cloud.** Whoever answers for the name could otherwise lead a gate there. For such a target, write the address.
- A run can have 256 connections open at once. The whole worker can have 256 for each slot, and at least 512. Over the limit a command gets status 503. An idle connection is closed after 10 minutes.

**What this does not stop:** a gate can send everything that it can read to a public address. Programs that ignore the proxy variables have no network. `BRT_SANDBOX_NET=host` gives this layer up, and `BRT_SANDBOX_GATE_NET=0` switches the network of all gates off.

### Hints

When a gate fails in the sandbox, the runner looks in its output for paths and hosts that the sandbox denies, checks them, and shows a hint such as "add this folder to `home_ro`". The output is written by code of an agent, so it can choose which path is named. That is why a hint offers a setting only when the baseline had the same hint. A hint never changes a verdict.

## Agent sandbox

BRT cannot check each tool call of an agent other than Claude. So the whole agent runs under bubblewrap, in a layout made from the one of the gates ([`agent-sandbox.ts`](../../packages/runner/src/agents/agent-sandbox.ts)):

| Part | What the agent gets |
|---|---|
| Files | The clone to write, except `.git`, `.claude`, `.grok`, `.mcp.json`, `AGENTS.md`, `CLAUDE.md` and the other guarded files. In a session that only reads, the whole clone is read-only, and it does not see a `.grok` folder of the clone or files in `$BRT_OUT` that an earlier session of the run made. The run says when such a `.grok` is hidden; when it is a link, the session does not start. For opencode the same holds for `.opencode`, `opencode.json`, `opencode.jsonc` and each `AGENTS.md` below the top, see [Instruction files](coding-agents.md#instruction-files). Hidden: all that the gate sandbox hides |
| Home folder | One of its own for each session, in the run folder (`.agent-home`). Between two turns only the conversation stays; settings, hooks and programs that a command put there are removed. No gate and no other session can read it. Tool folders are links that can only be read. A session that writes gets a copy of the caches of the setup, made once, as a session of Claude does |
| Environment | A short list. No token, no key and no login |
| Network | The model of the agent, through the login proxy. When the gates of the run have the network, also public addresses through a gate proxy of its own. The exceptions in `BRT_SANDBOX_GATE_ALLOW` do not count for an agent |
| Processes | Only its own. The sandbox ends with each turn, and everything that the agent started ends with it. The turn ends only after the last process is gone, and fails when one is left |

The agent does not start when the sandbox, its program or its login is missing. There is no start without the sandbox.

### The login proxy

The agent never has the login of the worker. Its home folder holds a made-up login with a random token, new at each start. The login proxy runs in the runner ([`model-proxy.ts`](../../packages/runner/src/agents/model-proxy.ts)), with one Unix socket per start of the agent, and puts the real key into each request.

- It accepts only the token of this start, and only the few methods and paths that the agent needs to reach its model. For Grok Build these are on `cli-chat-proxy.grok.com`; for opencode it is only `POST <address>/chat/completions` at the service that the owner of the worker set. Everything else is refused and named in the log once.
- It connects to one fixed host, over HTTPS. Only the service of opencode can have an `http` address, when the owner set one, and only a loopback, private, link-local or carrier (100.64.0.0/10) address. For a name the runner checks the address that it connects to. The sandbox still reaches nothing else there. It follows no redirect, and refuses `CONNECT` and upgrades.
- It passes on a fixed list of request headers, and sets those of the login itself. A header that it leaves out is named in the log once. It removes cookies and each answer header that holds the key. It never writes the key to a log or a file.
- An error text of the host goes on without the key, and only its first 64 KB.
- A request can have 32 MB, for opencode 12 MB. 16 requests can be open at once, with 64 MB together.
- One turn gets 500 requests to the model. The proxy counts them, and the usage that the answers tell, whatever the agent says. At the cost limit, and after the end of the turn, it refuses more of them, see [Cost and limits](coding-agents.md#cost-and-limits).

**Renewal.** The runner reads `~/.grok/auth.json` at each request and never writes it. When less than 10 minutes are left, or xAI refuses the key, it lets Grok Build renew its own login: it runs `grok models` outside the sandbox, in an empty folder, one at a time and for at most 60 seconds. This asks no model. After a 401 the proxy first asks xAI with a request of its own. Only when that one is refused too, it renews the login. A renewal that failed can be tried again after a minute; one that worked and left the same key is not. When it does not help, the run says that a person has to log in again.

**opencode.** Its made-up key is in the configuration that the runner writes for each start. The proxy reads the real one from `BRT_OPENCODE_KEY_FILE` at each request. It refuses a request for another model than the one of the worker, and writes the body of each request again with only the fields that it knows: a command in the sandbox cannot ask for a dearer model or a paid extra of the service. Messages can hold text, and images only as data in the request: the service itself would load any other address. A body with more than 200,000 values or 64 levels is refused before it is parsed. The key file must be in a folder that the sandbox hides as a whole, since a file that is hidden alone shows up again when another one takes its name. It asks for the usage in each stream. After five failures of the service in a row it tells opencode to stop, which would else try without an end. A 401 of the service counts as a key that is not good.

**What this does not stop:** an agent can use the model as long as it runs, and that costs money. It can send what it can read to its model and, with the network, to a public address.

### Which agents a worker has

The runner looks at its start, every minute and with each preflight: is there a program, does it tell its version, is there a sandbox, is there a login. For opencode also: does its service answer, and has it the model? When the answer changes, the runner connects again, and the new hello tells the server. A worker without another agent shows nothing.

## The guard

Some files make the runner, or a later session, run something: the git config and hooks, `.claude`, `.mcp.json`, and the instruction files that Claude Code loads. The runner keeps a hash of them in the record of the run and checks them after each shell command of a session, after each gate round and before each later command ([`guard.ts`](../../packages/runner/src/workspace/guard.ts)).

| Found | What happens |
|---|---|
| A new `.claude`, `CLAUDE.md` or `CLAUDE.local.md` below the top, or a new `.mcp.json` | Removed. Packages bring such files, so it is not treated as an attack |
| One that was there before is changed | The run stops, and its sessions end |
| A git file is changed, or `.git` holds a link | The run stops |
| Something cannot be read, or a limit of the check is reached | Counts as changed |

It fails closed on purpose. This has a price: a repo whose links lead to large trees outside the clone, such as the output links of Bazel or a global store of pnpm, can stop. The limits are constants in the code.

Known limits:

- The check comes after the command. Without the session sandbox, something that a command planted can run before the stop.
- A process that a command left behind can change files after the check. The next check finds it. With the session sandbox no process survives.
- Claude Code itself writes into `.claude` of the project in a few cases. On a worker without the session sandbox this can stop a run.

A folder that the runner removes is first moved out of reach of every sandbox (`quarantine/` in the state folder) and deleted there, so that a swapped link cannot lead the runner to another place.

## Git in the clone

- **`origin` holds no login.** The runner copies the address without user name and password. It gives the login of the source checkout to its own fetch and push only, through the environment. An address that it cannot clean for sure stops the run.
- **No filter runs.** The runner switches off every clean and smudge filter in its own git calls. So files of git-lfs are pointer files in the clone, and gates that need their content do not get it. A change of such a file is not captured.
- **The capture checks itself.** It uses an index of its own, takes attributes from the base, the tree and the work tree, and refuses a file whose bytes a checkout would change. It also checks the hash of every object that the diff reads, because a session can write objects.
- **Submodules are not initialised.** Their folders are empty. A round with files in such a folder is not captured.
- **A git repository inside the workspace** stops the capture, except in a folder that git ignores, such as a package that ships its `.git`.

**Files that git ignores are a real gap.** They are not in the diff and not delivered, but the gates can use them. BRT lists what is ignored now and was not ignored before the change. It does not list changes in folders that the base ignores already. For the folders that tests need most, the runner does more. This helps against a session that goes wrong. It is no wall against a hostile one.

| Folder | What the runner does |
|---|---|
| Caches of common test tools, made on the baseline | Removes them before each gate round |
| `node_modules` and Python environments that the **setup** made | Compares them with the state after the baseline or the last setup. When something changed, it removes them before the gates and runs the setup again |
| A Python environment that a **gate** made | Keeps it, because a new one costs minutes. The evaluation names files that changed between two rounds, and files that changed during the gates and are not a normal install |
| Other folders, for example `vendor/` or `target/` | Nothing. The gap is open there |

- The runner saves mode, size, change time and hash of each file, and reads a file again only when its change time is another one.
- A normal install during the gates is one that `pip` or `uv` wrote down: the hash in its `RECORD` file fits. Logs and work folders of a tool do not count.
- Caches that tools keep in `node_modules` while tests and builds run (such as `.cache`, `.vite`, `.vitest-cache`, `.tmp`), and `__pycache__`, are removed when they changed. They cause no new setup and no warning.
- A `node_modules` folder that a session made in another place counts too, because Node looks in the nearest one first. Files of the change do not count there, because the diff shows them.
- The limit is 100,000 files or 30 seconds. Above it, the setup runs again before each round, and an environment of the gates gives a warning.
- Generate code in the setup, not in a gate. What a gate writes into such a folder counts as a change, and the setup runs again before the next round.
- When the setup fails, no gate runs and the round has the error. The same happens when files of the change lie in a folder that the setup must install again, because the setup could delete them, and when the clone cannot be searched completely.

What stays open:

- A repo whose setup installs no `node_modules` folder: one that a session makes is not looked for.
- A clone with more than 1,000,000 entries at the baseline has no such check of the setup's packages in that run. The transcript has a line about it.
- A `RECORD` file that is rewritten together with the package file that it lists looks like a normal install.
- Code that a gate runs is the code of the session. What it changes in `node_modules` during a round is found only in the next round.
- The caches of packages that setup and gates share, `vendor/`, and build output such as `target/`.
- A package that the change takes out of the manifest stays installed until the setup runs again.
- Files that the base ignores already, see [What gates cannot see](trust.md#what-gates-cannot-see).

## Empty files after a stop

While a command runs, the session sandbox puts empty read-only files where a name may not be made, such as `.mcp.json`. When a session is killed, they can stay. The runner removes them, but only when no process of the run lives any more: deleting them earlier would open the names for that process. A next step waits up to 10 seconds for this and is refused with the names of the processes when they do not end.
