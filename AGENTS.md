# BRT Orchestrator — repo rules

The rules for every change in this repo, for people and for coding agents. How to work with them is in `docs/development/contributing.md`.

## What this is

Self-hosted web app that runs AI agents on your issues and tickets: your tests check each change, and you approve it before the pull request.

A control plane for Claude agents on several machines: orchestrator server, runner daemon per worker, web UI. Read `docs/architecture.md` and the page of your topic in `docs/architecture/` before a change; use its vocabulary (run, stage, session, agent node, gate, evidence pack).

## Commands

| Task | Command |
|---|---|
| Everything before a PR | `npm run check` |
| Tests only | `npm test` (one file: `npx vitest run <path>`) |
| Lint / types | `npm run lint` / `npm run typecheck` |

## Rules

1. **`packages/protocol` is the contract.** Server, runner and web all import it. A change there is a cross-package change: update every consumer and the recorded streams in the test kit in the same PR.
2. **Events are append-only history.** Add a new event type or an optional field. Do not rename or remove a field of an existing event; stored runs must stay readable. A breaking change raises `PROTOCOL_VERSION`.
3. **The pipeline is code.** An LLM works inside a stage. It never decides that a stage or a gate passed. The decision to deliver without a person is code over stored facts; text an agent wrote can stop it and can never allow it.
4. **No build step.** Packages export `./src/index.ts`; relative imports carry the `.ts` extension; only erasable TypeScript syntax (no `enum`, no parameter properties).
5. **Tests need no tokens.** Anything that talks to Claude Code goes behind the session driver interface and is tested with recorded streams.
6. **The runner never pushes, merges or deletes outside a run workspace**, with these exceptions, which only the orchestrator can start. (a) It pushes the run branch and opens the change request when the orchestrator sends the deliver step, after a person approved the run or after the orchestrator recorded a decision with the result automatic under a setting that a person switched on. (b) It merges that change request, through the forge and only at the commit it delivered, when the orchestrator sends the merge step after that decision with the result automatic. (c) It pushes a revert branch and opens its change request when the orchestrator sends the revert step after a person asked for it; when the change request it reverts was merged under (b), it then merges that revert change request, through the forge and only at the commit it pushed for the revert, when the orchestrator sends the merge step after at least one check of the forge ran on that commit and every check passed. (d) It pushes the run branch before an approval, and opens no change request, when the orchestrator sends the push step after a person with a login asked for it: only the tree the gates judged, and not while the branch has an open change request. So nothing is pushed before a person asks for it, and no change request is opened before the approval. It never merges locally, except the base commit into the run's delivered commit inside the run workspace when the orchestrator sends the base merge step, never pushes to a default branch, never forces, never uses administrator rights or bypasses a rule of the forge, and never deletes a branch. No session, gate or text of a run can start any of these steps.
   (a) to (d) are for ticket runs, on one repo and on a workspace; for a workspace run there is one revert per repo. The base merge step is for runs on one repo only. The server acts on a decision only when it runs with `BRT_AUTO_DELIVERY=on` and a person switched on and bound every level that applies (each changed repo, the workspace, the project). Without that variable it runs in shadow mode: it records the decision, and every delivery waits for a person. See `docs/architecture/automatic-delivery.md`.
7. **Docs follow the code.** A new `BRT_*` variable, `/api` route, event type, command or installer option goes into its page under `docs/reference/` in the same PR; `packages/testkit/src/docs.test.ts` fails otherwise. User-facing behaviour changes update the matching guide in `docs/guides/`.
