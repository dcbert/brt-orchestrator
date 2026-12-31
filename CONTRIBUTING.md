# Contributing to BRT Orchestrator

Thank you for your help. BRT is a beta, and one person maintains it. So an answer can take some days, and small changes are easier to accept than large ones.

## Tell us something

- **You found a bug, or you tried BRT and want to say how it went:** [open an issue](https://github.com/dcbert/brt-orchestrator/issues/new/choose) and pick a form. A question goes into "I tried BRT".
- **You found a security problem:** do not open an issue. Report it in private, see [SECURITY.md](SECURITY.md).

Issues are public. Remove tokens, private code and names of companies or machines from what you paste.

## Send a change

1. **For more than a small fix, open an issue first** and wait for an answer. The [roadmap](docs/roadmap.md) says what is planned and what is not. This saves you work that we cannot merge.
2. Fork the repository and make a branch.
3. Read the rules in [AGENTS.md](AGENTS.md). They are for people and for coding agents.
4. Run the check before you open the pull request:

   ```sh
   npm ci
   npm run check   # lint, types, tests; needs no Claude login and no tokens
   ```

5. Open the pull request and fill in the template. One subject for each pull request.

The checks of your pull request start only after the maintainer allows them. This is normal: it protects the project from code that nobody has read.

You may use a coding agent, also BRT itself. You are responsible for what you send: read it, and say in the pull request that an agent wrote it.

Set-up, packages, tests, web UI and documentation are explained in the [guide for contributors](docs/development/contributing.md).

## Licence

BRT is under the [Apache License 2.0](LICENSE), and so is what you send for inclusion, unless you say otherwise.

The [code of conduct](CODE_OF_CONDUCT.md) applies everywhere in this project.
