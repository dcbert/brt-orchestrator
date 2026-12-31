# Give each person a login

With users, every person logs in with a token of their own. The server then knows who did what, and you can end the access of one person without the others.

**There are no roles.** Every user can do and see everything: approve and stop runs, enrol machines, change the settings and automatic delivery. Projects are views, not permissions.

**A disabled user may have left things behind.** `user disable` ends the logins of that person and stops nothing else. A machine token, a webhook URL, a switch or a run goes on until a person ends it. The command prints that list. A [schedule](schedules.md) is the exception: a schedule that this user saved or switched on last switches itself off.

All commands run on the server, with the same `BRT_DB`, also while the server runs. In the Docker install, put `docker compose run --rm --no-deps orchestrator` before each command below. Every command: [cli.md](../reference/cli.md#orchestrator-packagesserversrcmaints). Before you start, put the server behind TLS on a host name that only BRT uses ([Deploy the orchestrator](deploy-orchestrator.md#tls)): a token or a cookie on plain HTTP can be read on the network.

## Add the users

1. Add each person, and give them the printed token over a safe channel. It is shown once.

   ```sh
   node packages/server/src/main.ts user add ana "Ana Rossi"
   ```

2. Each person opens the web page and logs in with that token. The account button at the right of the top bar shows the name; **Log out** is behind it.
3. Check that everybody could log in: `node packages/server/src/main.ts user list` shows the users, and `access-log` shows who changed something.
4. Switch the shared login off. As long as it is on, everybody who knows the shared token gets in, without a name.

   ```sh
   node packages/server/src/main.ts shared-login off
   ```

   When nobody can log in afterwards, `shared-login on` is the way back.

The server does not start with `BRT_AUTH=off` while there are users. A server that already runs with it stays open to everybody until you restart it.

Two names can look the same with letters of another alphabet, for example a Cyrillic "Е" in "Eve". So every list and log shows the id next to the name: look at the id.

## When somebody leaves, or a token leaked

```sh
node packages/server/src/main.ts user disable ana   # for good
node packages/server/src/main.ts user token ana     # the person stays and gets a new token
```

Both end every open login of the user at once and print what goes on, each item with the command or the page that ends it:

| On the list | What to do |
|---|---|
| The shared login is on | `shared-login off`, or a new shared token |
| A machine whose token the user got, or that the user enabled | `machine-token <id>` or `machine-disable <id>` |
| A machine where it is not recorded who got the token (from before this version, or made by an older server) | `machine-token <id>` if the person may have the token |
| A machine without a token of its own | `machine-token <id>`, and remove or change `BRT_RUNNER_TOKEN` |
| The webhook URL or the public URL that the user changed last | Set the URL again. The page shows the webhook URL masked, and two addresses at one provider look the same, so looking is not enough. When you set the same URL again, the line stays |
| Automatic delivery: a switch, a binding or a condition the user changed last, the last release of **Stop all**, a project the user deleted, a member the user removed | Check it on the Settings page. A deleted project or a removed member can be one condition less for a delivery |
| A run the user started, wrote to, approved or gave another cost limit, and that is not final; a revert that did not end | Open the run; stop or discard it if it is not meant |

**On no list: memory notes, templates and presets that the user saved**, also the default preset of a project. They go on being used in new runs. Look at the notes on the **Memory** page, and at **Templates**, **Presets** and **Projects** on the **Settings** page. The log of a repo on the Memory page says who made a change ("A person, not recorded" for changes from before this version, with the shared login and with `BRT_AUTH=off`); the change log of the presets does not.

The list is made from what the server recorded, so it does not know changes from before this version. A run on a worker without the sandbox can read the token of the runner: that is on no list. The commands end nothing of this by themselves.

## See who did what

`access-log` prints every change of machines, settings, automatic delivery, projects, runs and users: the time, who, the action and its target. `access-log --user ana` prints the lines of one user. The log says which settings changed, not their values, and never holds a token, the webhook URL or the text of a message. Nobody can read it in the web page. It is a record, not proof: whoever can write the database can change it. Names stay in it after a user is disabled.

The web page shows who did what to a run. **Details** on the run page has **Started by**, **Last evaluation by** and **Stopped by**; the transcript has the name on each evaluation, stop, change of the cost limit and message to a ticket run (a message to a prompt run is only in the access log); the memory log has the id of the user.

- A name that somebody typed with the shared login shows as "shared login, typed 'Ana', not checked", never as a user.
- "Not recorded" means that the server does not know: a run from before this version, the shared login where no name is asked for, or a server without login.
- The name of a disabled user stays on their old runs.

## Say that you look at a run

A run that waits has a line on its page, in every view (on the station **You** of a ticket run it stands under the steps). **I look at this** puts your name there, on the Board and in the list of **Needs you**. **Release** takes it away. When it is somebody else, **Take over** asks first.

It is a sign for the others and not a lock: everybody can still evaluate, message or stop the run. It ends with the evaluation, or when the run no longer waits. The shared login sees it but cannot set it, because it names nobody.

## Get notifications only for your runs

In **Settings > Browser notifications**, **Only for the runs that I started or claimed** leaves out the runs of other people. It is off by default, it is for this browser only, and it shows only when you log in as a user. A run that you claimed still gives you a note when it is delivered, but only while this page stays open: after a reload the browser no longer knows a claim that has ended. The counts, the title of the tab and the **Needs you** list still have every run.
