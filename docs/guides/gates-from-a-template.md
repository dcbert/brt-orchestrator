# Add gates from a template

A repo without gates gets no build, no test and no lint in a ticket run. The run can still pass: "passed" then only means that the change is not empty and not too large. This guide gives a repo its gates in a few minutes, from a template. A repo that you do not have yet gets them from [`new-repo`](new-application.md).

## See which repos have no gates

The runner checks `agent-docs/gates.json` in its preflight, at its start and then every hour. The web shows the result before a run starts:

- **Fleet page**: each repo of a machine without gates has a warning mark, and the row says "No gates defined for ...: runs will not be verified", with the command to run on that machine and a **Set up gates** button. A repo whose entry is refused (the file is not valid, or the gate sandbox refuses its sandbox settings) has the mark too, and the preflight list says why.
- **New run page**: for a ticket run, the repository field says "No gates defined for ...: runs will not be verified" when a machine that can take the run has no gates for the repo, with the same command and button.

A runner older than this check does not report gates. The web then says that it is unknown whether the repo has gates. It never says "no gates" for it.

## Ways to add the entry

| Way | Who writes the file | Use it when |
|---|---|---|
| [**Set up gates** in the web page](#make-the-text-in-the-web-page) | You: the page only makes the text | You want to adjust the commands before you put them in place |
| [`gates-init <repo>` on the worker](#let-the-worker-propose-them) | The command, after it asked you | Best first try: it reads the files of the repo |
| [`gates-init <repo> <template>`](#pick-a-template) | The command | You want a template as it is |
| [By hand](#write-your-own-commands) | You | PHP, Ruby, C, C# and everything else without a template |

The page and the command use the same templates, and an unchanged template gives the same entry.

## Make the text in the web page

1. Open **Set up gates** in the machine's panel on the Fleet page (below the repos), or below the repository on the New run page.
2. Choose a template, or **Other: write the commands** for an empty gate. The page cannot see the files of the repo, so it says for which files a template is meant.
3. Change, add or remove setup steps and gates. Each has a command, a folder and a timeout; a gate also has an id, what counts as passed, and whether it is required. A value that the runner would refuse or could not use shows an error at its field (for example a folder outside the repo, or a timeout above 2147483 seconds), and the text appears again when you correct it. Keep at least one gate: the runner does not check an entry without one, and runs stay unverified.
4. **Read every command.** They run on the worker, for the gates check and in the runs of the repo.
5. Copy the text and put it in `agent-docs/gates.json` in the workspace folder of the runner (`BRT_WORKSPACE_ROOT`) on the machine that the page names. When several machines have no gates for the repo, do it on each of them. It is not a file of the repo.
   - **No file yet**: make the file with exactly this text. Use it also for a file that is empty or has only `{}`: replace the whole file.
   - **The file exists**: paste the text right after the first `{`. It ends with a comma, so the entries of the other repos follow it. In a file without another entry that comma makes the JSON invalid. When the file has an entry for the repo already, first copy its `sandbox` settings into the new entry, then remove the old one: with two, the last one in the file counts.
6. See the result in the same dialog or later on the Fleet page, see [below](#the-runner-checks-the-gates-by-itself). Where the runner does not check by itself (`BRT_IDLE_DOCTOR=off`, or an older runner), run `doctor <repo>` on the worker.

The page sends nothing to the server or to the worker, and it keeps nothing: a closed dialog loses your changes. Sandbox settings (`sandbox`) are not in the form; add them to the file by hand. For a repo whose name is not a valid alias (letters, digits, `_`, `.` or `-`, at most 100 characters), or is `__proto__`, the pages show the reason and no command or button. A mistake in `gates.json` stops the ticket runs of every repo of that workspace until you correct it, so look at the Fleet page after a change.

## Let the worker propose them

On the worker, in the runner's checkout, as the runner's user and with its environment (for the systemd unit: `BRT_ENV_FILE=~/.config/brt/runner.env`):

```bash
node packages/runner/src/main.ts gates-init <repo>
```

With Docker: `docker compose run --rm --no-deps worker gates-init <repo>`. The [setup step](docker.md#logins-and-repos-of-the-worker) does the same for each new repo.

1. It reads the checkout. For Node it takes the scripts `build`, `lint`, `typecheck`, `type-check` and `test` that `package.json` has, and no others. For Python, Go, Rust and Java it takes the template that fits. A Python repo with only `requirements.txt` gets pytest.
2. For npm it shows what each script runs. It names the other languages that it finds at the root of the repo and does not test.
3. It says which languages of the repo the worker does not have, and how to install them.
4. It asks, then runs the commands on a new clone in the gate sandbox, as `doctor <repo>` does. On a worker without the gate sandbox (`BRT_SANDBOX=off`, or `auto` where it does not work) it says so, and only a typed `y` starts them.
5. It asks what to keep: everything, only what passed, or nothing. Nothing is written before that answer.

Without a terminal it only prints the proposal. `gates-init <repo> --yes` asks nothing and keeps the gates only when all of them passed. It needs the gate sandbox. A repo that has an entry is not changed.

It looks at the root of the repo only. For a project in a subfolder, write the entry yourself with `cwd`.

## Pick a template

| Template | For | Setup (with the network) | Gates |
|---|---|---|---|
| `node-npm` | Node.js with npm and a lockfile | `npm ci` | `npm run build`, `npm run lint`, `npm test` |
| `python-pytest` | Python with pytest | a venv in `.venv`, which hides itself from git, then `pip install -e . pytest` | `pytest` with a JUnit report |
| `go` | Go modules | `go mod download` | `go build ./...`, `go vet ./...`, `go test ./...` |
| `rust` | Rust with Cargo | `cargo fetch --locked` | `cargo build`, `cargo test` (both `--offline`), `cargo fmt --check` |
| `java-maven` | Java with Maven | `mvn verify` once, with test failures ignored | `mvn -o verify` |
| `java-gradle` | Java with the Gradle wrapper | `./gradlew check` once, with test failures ignored | `./gradlew --offline cleanTest check` |

The files are in `packages/protocol/src/runs/gate-templates/`. The runner and the web page read the same files.

Each template is tested by the doctor on the repo that [`new-repo`](new-application.md) makes with it (one source file, one test) in `packages/runner/src/setup/gate-templates.test.ts`, in the gate sandbox with the gate network off; the setup downloads through the gate proxy, as on a worker. The samples whose setup downloads run only with `BRT_TEMPLATE_NETWORK_TESTS=1`. `bash scripts/template-tests.sh` runs them in a container; run it after a change to a template or to the doctor ([Contributing](../development/contributing.md#tests-that-run-real-processes)).

| Template | Tested by the doctor | Toolchain | Where |
|---|---|---|---|
| `node-npm` | yes | Node.js 26.15 with npm 12.2; Node.js 24.24 with npm 11.21 | Arch Linux host; container of an earlier runner image, with Node.js 24 |
| `python-pytest` | yes | Python 3.14; Python 3.11 (pytest from PyPI) | Arch Linux host; container |
| `go` | yes | Go 1.27 | Arch Linux host |
| `rust` | yes | Cargo and rustc 1.100 | Arch Linux host |
| `java-maven` | yes | Maven 3.8.7, OpenJDK 17.0.21; Maven 3.9.9, Temurin 17.0.21 | container; Arch Linux host |
| `java-gradle` | yes | Gradle 8.11.1 (wrapper), OpenJDK 17.0.21 | container |

Each run was in the gate sandbox (bubblewrap) with the gate network off. The container is the runner image, which has Python, with Java, Maven and Gradle added.

## Add the entry and run the doctor

```bash
node packages/runner/src/main.ts gates-init <repo> <template>
```

It adds the entry of `<repo>` to `agent-docs/gates.json` of the workspace (`BRT_WORKSPACE_ROOT`). It creates the file when there is none and keeps the entries of the other repos. It refuses when the repo has an entry already, or when the file is not valid; then it changes nothing. After that it runs `doctor <repo>`: the setup and the gates on a new clone, in the gate sandbox, as the baseline of a run. Exit code 0 when everything passed, 1 when the setup or a required gate failed or the file was not changed, 2 for a wrong command line.

Only this command and you write the file. The server never asks a runner to write it.

## Write your own commands

A gate is any command that ends with exit code 0 when the repo is fine. Use what your CI runs. Install in `setup`, check in `gates`. These entries were run once with a small project in the gate sandbox, with the tools of [`BRT_WORKER_TOOLS`](docker.md#tools-of-your-repos):

```json
{
  "php-app": {
    "setup": [{ "cmd": "composer install --no-interaction --no-progress" }],
    "gates": [{ "id": "test", "cmd": "vendor/bin/phpunit tests" }]
  },
  "ruby-app": {
    "setup": [{ "cmd": "bundle config set --local path vendor/bundle && bundle install" }],
    "gates": [{ "id": "test", "cmd": "bundle exec rake test" }]
  },
  "c-app": {
    "gates": [
      { "id": "build", "cmd": "cmake -S . -B build && cmake --build build" },
      { "id": "test", "cmd": "ctest --test-dir build --output-on-failure" }
    ]
  }
}
```

For C# (`dotnet build`, `dotnet test`) the worker needs the .NET SDK, which `BRT_WORKER_TOOLS` does not have: install it in [your own image](runner-image.md#language-stacks). This was not tried.

Put the entry in `agent-docs/gates.json` of the workspace and run `doctor <repo>`. When a program is missing on the worker, the doctor names it and how to install it.

## Adjust the commands

A template is a start. Open `agent-docs/gates.json` and make each command fit the repo, then run the doctor again:

```bash
node packages/runner/src/main.ts doctor <repo>
```

- **`node-npm` in a repo without a lockfile.** `npm ci` installs from `package-lock.json`, so the setup fails in a repo without one, and the doctor names the cause above the output of npm. Commit the lockfile (`npm install` writes it), or make the setup command `npm install --no-package-lock`, which leaves no new file in the change.
- **Remove a gate that the repo does not have**, or the doctor shows it as failed. For example, `node-npm` runs `npm run build` and `npm run lint`, and npm fails when the script is missing. Add the checks the repo has (a type check, a second test folder with `cwd`).
- **A repo without tests.** `go test`, `cargo test` and `mvn verify` pass when there is no test, so the gate says nothing. `pytest` fails with exit code 5 when it finds no test.
- **Rust library without `Cargo.lock`.** `cargo fetch --locked` fails when the repo does not commit `Cargo.lock`. Commit the lock file, or remove `--locked` from the setup and the gates (`cargo fetch` then writes the lock file in the clone; add `Cargo.lock` to `.gitignore` so a run does not deliver it).
- **Maven and Gradle build once in setup.** A tool cannot list everything a build will download: `mvn dependency:go-offline` misses the lifecycle plugins and the JUnit provider of Surefire, and a Gradle dependency report does not download the test runtime. So the setup runs the whole build once, with the network, and ignores test failures (`-Dmaven.test.failure.ignore=true`, and for Gradle a small init script that sets `ignoreFailures` on each test task). A test that fails on the base therefore does not stop the run; the gate judges it. A build that does not compile on the base stops the setup. The Gradle gate runs `cleanTest` first, because Gradle would otherwise reuse the test results of the setup and not run the tests again. Setup takes longer, because it runs the tests once.
- **Maven plugin versions.** The default `maven-compiler-plugin` of Maven 3.8 does not know `maven.compiler.release`. Pin the plugins you use in the `pom.xml`, as a build that must work offline needs anyway.
- **Install only in setup.** Setup always has the network. Gates may run without it (`BRT_SANDBOX_GATE_NET=0`, or `"network": false` in the repo's entry). So a gate must not download: the templates use `--offline` or `-o` where the tool has it.
- **Caches.** In the gate sandbox the home folder is hidden except the tool folders; `~/.cargo` and `~/go` are read-only there, and `~/.cache` and `~/.npm` are writable. So the `go`, `rust`, `java-maven` and `java-gradle` templates keep their downloads under `~/.cache` (`GOMODCACHE`, `CARGO_HOME`, `-Dmaven.repo.local`, `GRADLE_USER_HOME`), in each command. A Cargo, Maven or Gradle config of your home folder is then not read.
- **Ignore what setup writes into the clone** (`node_modules/`, `*.egg-info/`, `target/`, `build/`) in the repo's `.gitignore`, or the change of a run holds it. The Python template writes a `.gitignore` into `.venv`, as Python 3.13 and newer do; an own setup command must do the same, or the repo must ignore `.venv/`.
- **The agent has the same packages.** On a worker with both sandboxes, the agent gets a copy of the caches that the setup filled, so it can run the build itself, without the network. The gates never read that copy. Of very large caches only a part is copied; the agent can read the rest, but not write it, and the log of the run says so.
- **Java through the proxy.** Setup and gates reach the network through the proxy of the runner. BRT tells Gradle and Maven about it (`GRADLE_OPTS`, `MAVEN_OPTS`). A value that is there already is kept, and the proxy is added to it. If your command sets one of them, add to it and do not replace it: `export GRADLE_OPTS="$GRADLE_OPTS -Xmx2g"`. Another Java program needs `export JAVA_TOOL_OPTIONS="-Dhttps.proxyHost=127.0.0.1 -Dhttps.proxyPort=${HTTPS_PROXY##*:}"` first in its command.
- **"Too many open connections in the BRT gate proxy".** The build had more than 256 downloads open at the same time. This is a limit of BRT and no error of the server of the packages. Use fewer parallel downloads.
- **JUnit reports.** A gate with `"parser": "junit"` is judged by the names of its failing tests against the base commit, not by its exit code. It must write `$BRT_OUT/junit.xml`. The `python-pytest` template does this.
- When a gate fails only in the sandbox, the doctor prints sandbox hints with the setting that would allow it.

Every field is in [workspace-kit.md](../reference/workspace-kit.md#agent-docsgatesjson).

## Tests that need a database

The gates run in a sandbox with a network of its own, so a database of the worker or of the LAN is out of reach. There are two ways.

**Start the database in the gate command (recommended).** Each run then has its own empty database, and nothing is opened. The programs of the database must be installed on the worker. A Postgres in `/tmp`, which is private to the command:

```bash
export PATH="/usr/lib/postgresql/16/bin:$PATH" &&
initdb -D /tmp/pg -A trust -U postgres >/dev/null &&
pg_ctl -D /tmp/pg -l /tmp/pg.log -o '-h 127.0.0.1 -k /tmp' -w start >/dev/null &&
DATABASE_URL=postgresql://postgres@127.0.0.1:5432/postgres pytest
```

Put it in a script of the repo and call the script in the gate. The database ends with the command. Postgres does not start as root, so the runner needs a user of its own, as the install guides make it.

**Open one database of the network.** The owner of the worker sets this in the environment of the runner and starts it again:

```bash
BRT_SANDBOX_GATE_ALLOW=15432=10.1.2.3:5432
```

The gates and the setup of **every** repo of this worker can then connect to `127.0.0.1:15432`, and BRT passes the connection to `10.1.2.3:5432` and to nothing else. The code of the agent runs in the gates, so it can read and change that database: use one that holds only test data. The local port is another one than 5432 on purpose, so that a database that a gate starts itself can still use 5432. Write the IP address of the database and not its name: who can change the answer for a name decides where the gates connect to. BRT refuses a name that leads to the worker itself or to a link-local or cloud metadata address. The Fleet page shows the target under **Opened for gates**, and the evaluation page of a run names it. `BRT_SANDBOX_GATE_ALLOW=10.1.2.3:5432` without the local port does not help a database driver, because it holds only for programs that use an HTTP proxy.

## Submodules and Git LFS

- **Submodules.** BRT does not fetch them. Their folders are empty in a run, and a setup command must not fill them: BRT could then not record the change of the agent. The preflight warns about such a repo, on the Fleet page and on the New run page, and the gates check fails when a command leaves files in such a folder. Take the code in another way, for example as a package that the setup installs outside the repo, under `~/.cache`.
- **Git LFS.** BRT does not download the files. A run and its gates see small pointer files. The same two pages say how many files this is. Leave out the gates that need the content.

## The runner checks the gates by itself

When a repo gets its first gates entry, or the entry changes, the runner runs the doctor for it once: setup and gates on a new clone, in the gate sandbox. It does this only while it has no run at work, one repo at a time. When a run arrives, the check stops at once and the repo is tried again later, at first after 5 minutes and then after a longer time. A change of the gate sandbox settings or of the checkout path also starts a new check. The check uses no slot. A busy worker can therefore take a long time to check a repo.

The Fleet page (open the machine, **Gates check**) and the New run page (below the repository) show the result with its time:

| Result | Meaning |
|---|---|
| not checked yet | The entry is new or changed, and the runner had no quiet time for it |
| passed | Setup and every required gate passed on the default branch |
| failed | The ids of the required gates that did not pass, or the setup step that failed |
| could not run | The repo could not be cloned, or the entry is refused. The runner tries again after a day |
| off | `BRT_IDLE_DOCTOR=off` on this machine |

A failed check is a warning. Runs still start, and automatic delivery does not look at it. The pages never show the output of a command, because it can hold secrets. To see it, run `node packages/runner/src/main.ts doctor <repo>` on the worker.

The runner does not check again when you fix something outside `gates.json`, for example a missing tool or a broken test on the default branch. Run the `doctor <repo>` command after such a fix: its result replaces the old one on both pages within about a minute. The runner starts no check of its own while the command works.

## After the change

The runner looks at the file every 15 seconds, and the Fleet and New run pages then show the new state. No restart is needed. An older runner shows it after its next preflight: press **Run preflight now** in the machine's panel. A change of `REPOS` in `workflow.env` still needs a restart. A run reads `gates.json` when it is prepared, so the next run uses the new gates at once.
