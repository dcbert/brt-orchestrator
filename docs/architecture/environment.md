# Environment of commands

The environment of the runner holds logins: a runner token, an API key, a forge token. This page says which variables reach which command. The code is in [`git-env.ts`](../../packages/runner/src/forge/git-env.ts), [`gh-env.ts`](../../packages/runner/src/forge/gh-env.ts) and [`gates.ts`](../../packages/runner/src/gates/gates.ts).

Every list here names what passes. Everything else is dropped. At start the runner prints one warning with the names of the `GIT_*`, `GH_*` and `GITHUB_*` variables it drops, never their values. If a setting of yours has no effect, look there.

**This is a second layer, not a boundary.** Without the [gate sandbox](sandbox.md#gate-sandbox), code of the repo runs as the user of the runner. It can then read the environment of the runner in `/proc`, and the files of that user. Put the runner token in the env file and not in the environment that starts the runner. The systemd units do this.

## Setup steps and gates

Both run code of the repo. Both get the same short list, with and without the sandbox:

| Passes | Why |
|---|---|
| `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `TERM`, `TZ`, `NO_COLOR`, `FORCE_COLOR` | Tools need them |
| `LANG`, `LANGUAGE`, `LC_*` | Language of output and file names |
| `http_proxy`, `https_proxy`, `no_proxy`, the upper-case forms, `SSL_CERT_FILE`, `SSL_CERT_DIR`, `NODE_EXTRA_CA_CERTS` | Certificates and proxies of a company. In the gate sandbox BRT puts its own proxy into the proxy variables, see below. A login in a proxy address that passes can end up in the output of a gate |
| `NVM_DIR`, `NVM_BIN`, `PNPM_HOME`, `CARGO_HOME`, `RUSTUP_HOME`, `PYENV_ROOT`, `GOPATH`, `GOROOT`, `JAVA_HOME` | Where language tools are |
| Some `GIT_*` | See [below](#git) |
| `GH_CONFIG_DIR`, `GLAB_CONFIG_DIR`, `TWG_CONFIG_DIR` | Set to an empty folder |
| The switches of git hook managers | Set by the runner, see [below](#git-hook-managers) |
| `TMPDIR` and the cache folders of npm, yarn, pip, uv and `XDG_CACHE_HOME` | Only without the sandbox. In the sandbox they would point to a place that cannot be written |

**A proxy of your company is not used by the gate sandbox.** BRT's proxy connects directly, and the runner says so at start. When setup and gates need your proxy, set `BRT_SANDBOX_NET=host`. Setup and gates can then also reach the local services of the worker and private networks.

| Only setup | Only gates |
|---|---|
| `CI`, when the runner has it | `CI=1` and `BRT_OUT`, the folder for reports |
| The names in `BRT_SETUP_ENV` | |

So these never reach a gate: the runner token, `ANTHROPIC_*`, `CLAUDE_CODE_*`, tokens of a forge, a tracker, a cloud or a registry, `SSH_AUTH_SOCK`, and the D-Bus session.

### `BRT_SETUP_ENV`

A comma-separated list of variable names that setup steps may see, for example `NPM_TOKEN` for a private registry.

- The value must be in the environment that started the runner. A value that is only in `runner.env` does not reach setup, and the runner warns.
- These names are always refused: the runner token, `BRT_HOOK_SECRET`, every `CLAUDE_CODE_*`, `ANTHROPIC_*`, `GIT_*` and `TWG_*`, the tokens of the forge CLIs, `SSH_AUTH_SOCK`, `SSH_ASKPASS`, `DBUS_SESSION_BUS_ADDRESS`, and the three config folders.
- **Every setup step of every repo on the worker can read such a token,** and so can the packages that it installs.
- When the setup got such a variable and fails before a later gate round, the session that must fix it gets the command and the exit code, but not the output. The transcript keeps the output for a person.

**Gates have no such list, on purpose.** A session writes the code that a gate runs, and it can print a token into the output. A gate that needs a login is not supported. A gate that needs another variable sets it in its own command, for example `VIRTUAL_ENV=.venv pytest`.

## Git

The runner starts git with settings of its own that switch off hooks, the file system monitor, submodules and the `ext` transport. A `GIT_*` variable from outside could win over them, so only these pass:

| Variable | Runner's own git and `gh` | Sessions, setup and gates |
|---|---|---|
| `GIT_CONFIG_GLOBAL`, `GIT_CONFIG_SYSTEM`, `GIT_CONFIG_NOSYSTEM` | yes | yes. Config files rank below the settings of the runner |
| `GIT_SSL_CAINFO`, `GIT_SSL_CAPATH`, `GIT_HTTP_PROXY_AUTHMETHOD` | yes | yes |
| `GIT_AUTHOR_*` and `GIT_COMMITTER_*`, name and email | yes | yes |
| `GIT_ALLOW_PROTOCOL` | yes, without `ext` | yes, without `ext` |
| `GIT_PROTOCOL_FROM_USER`, `GIT_CEILING_DIRECTORIES`, `GIT_NO_LAZY_FETCH`, `GIT_LFS_SKIP_SMUDGE`, `GIT_TERMINAL_PROMPT` | yes | yes. They can only make git do less |
| `GIT_SSH`, `GIT_SSH_COMMAND`, `GIT_SSH_VARIANT`, `GIT_PROXY_COMMAND`, `GIT_EXEC_PATH` | yes | no. They name a program, and it could use the ssh login of the runner |
| `GIT_SSL_CERT`, `GIT_SSL_KEY`, `GIT_SSL_CERT_PASSWORD_PROTECTED` | yes | no. A client certificate is a login |
| Every other `GIT_*`, for example `GIT_DIR`, `GIT_CONFIG_COUNT`, `GIT_TRACE` | no | no |

`GIT_ALLOW_PROTOCOL` must hold `file`, because the runner clones the checkout on its own disk.

### Credential helpers

The runner reads a login in this order: the address of the source checkout, the credential helpers of its user, then ssh. **It never writes to a helper.** Git would normally store a login that worked and delete one that was refused, and so change the files of the person. The runner puts a small helper of its own in between, which only reads.

This was tested with the helpers `store` and `cache` and with a shell command. It was not tested with the Git Credential Manager, `osxkeychain`, `libsecret` and `git-credential-oauth`. A helper that keeps a new token only through "store" may ask for a new sign-in at each call.

Sessions and gates have no credential helper. Setup steps are commands of the repo, so their git uses the helpers of the user, when the sandbox does not hide them.

## `gh`

| Variable | Runner's `gh` and git | Why |
|---|---|---|
| `GH_TOKEN`, `GITHUB_TOKEN`, `GH_ENTERPRISE_TOKEN`, `GITHUB_ENTERPRISE_TOKEN`, `GH_CONFIG_DIR` | kept | The login |
| `GH_HOST` | set for every call | The host comes from `FORGE_HOST`, else from `origin`. An inherited value would send calls to another host |
| `GH_TELEMETRY` | kept, except the value `log` | |
| `GH_REPO`, `GH_DEBUG`, `GH_PAGER`, `GH_BROWSER`, `GH_EDITOR`, `GH_PATH`, `GH_FORCE_TTY`, and all others | dropped | They pick another repo, write requests into error texts, or name a program |
| `DEBUG`, `PAGER`, `BROWSER`, `EDITOR`, `VISUAL`, `CLICOLOR_FORCE`, `GLAMOUR_STYLE` | dropped for `gh` only | `gh` reads them too |

A `GH_TOKEN` line in `runner.env` does not log `gh` in: that file goes only into the configuration of the runner.

Sessions, setup and gates get no token, an empty config folder, and no way to the keyring of the desktop, where `gh` and `glab` keep a login by default. The same is true for `glab` and `twg`. The sandboxes hide `~/.config/gh`, `~/.config/glab-cli` and `~/.config/twg`. **When you keep one of these folders in another place, put it under a folder that the sandbox hides.**

## Git hook managers

Tools such as husky write into `.git` during an install, and the [guard](sandbox.md#the-guard) would stop the run. So setup and gates run with switches that keep them quiet: `HUSKY=0`, `HUSKY_SKIP_INSTALL=1`, `HUSKY_SKIP_HOOKS=1`, `SKIP_INSTALL_SIMPLE_GIT_HOOKS=1`, `SKIP_SIMPLE_GIT_HOOKS=1` and `LEFTHOOK=0`.

`lefthook install` and `pre-commit install` have no such switch. In the sandbox their write fails. Without it the guard stops the run. Husky 5 to 8 were not tested.
