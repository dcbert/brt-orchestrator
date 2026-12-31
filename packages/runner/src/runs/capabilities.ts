import { BASE_MERGE, CHANGE_REQUEST_CHECK, FILE_READ, FORGE_PROTECTION, LOCAL_COPY_START, MEMORY, MERGE, PLAN_STEP, PLAN_WORKSPACE, PREFLIGHT_RUN, PUSH_BRANCH, READ_ONLY_PROMPT, REMOTE_BRANCH_START, RESULT_ONLY, RESUME_SESSION, REVERT, TICKET_COMMENT_MERGE, TICKET_COMMENT_RETRY, TICKET_LIST, TICKET_LIST_KEYS, TICKET_LOOKUP, TYPED_TASK, WORKSPACE_MERGE, WORKSPACE_PICK } from "@brt/protocol";

export interface CapabilityFacts {
  // It has a workflow.env whose forge and tracker it can use together.
  ticket: boolean;
  // The tracker of workflow.env reads tickets named by a key, so the server places such a run only where it can be read.
  reads_keys: boolean;
  // The tracker of workflow.env can list the open tickets with a label.
  lists_tickets?: boolean;
  // It has a workspace name. Counts only with ticket.
  workspace: boolean;
  preflight: boolean;
  // How it is installed, when it runs in a container: COMPOSE, COMPOSE_RUNNER or CONTAINER.
  install?: string | undefined;
}

/**
 * What the runner says in its hello. The server sends a command or a field only to a runner that says it knows it, so
 * the tests of the server take their lists from here.
 *
 * ticket_comment: this runner knows ticket.comment. It comments with the tracker in the run record, so the TRACKER
 * of workflow.env today does not matter. ticket_comment_retry: it knows ticket.comment with retry. read_only_prompt: it
 * starts the session of a prompt run read-only when run.start says read_only.
 * ticket_lookup: it answers the ticket.lookup frame, so it says it only with the capability "ticket".
 * ticket_list, ticket_list_keys: it answers the ticket.list frame of a schedule, with issue numbers or with ticket keys,
 * so it says one of them only with the capability "ticket".
 * local_copy_start: it takes a run.start with allow_unfetched_base of a ticket run it refused with BASE_NOT_FETCHED.
 * remote_branch_start: it knows ask_remote_branch, from_remote_branch and branch, and takes a run.start with one of
 * the last two of a ticket run it refused with REMOTE_BRANCH_FOUND.
 * preflight_run: it answers the preflight.run frame, so it says it only when it runs a preflight.
 * forge_protection: it answers the forge.protection frame with what its forge login reads, so it says it only with
 * the capability "ticket".
 * merge: it runs change_request.merge for the ticket runs it delivered. No variable of the worker turns it off.
 * revert: it runs change_request.revert, and change_request.merge for the revert it pushed.
 * base_merge: it runs run.merge_base for them, and gates.run with base_merge.
 * change_request_check: it knows `earlier` and `automatic` of run.deliver, and per repo of workspace.deliver.
 * compose, compose_runner, container: not a function. The web page names the commands that work for this machine: the
 * Docker install of compose.yaml, deploy/docker-compose.runner.yml, or another container.
 * file_read: it answers the file.read frame with a changed file of a captured round.
 * typed_task: it prepares a ticket run with a typed task without a tracker, a forge or a fetch, keeps its change with
 * run.keep and answers the change.read frame.
 * result_only: it knows `result_only` of run.deliver, workspace.deliver and change_request.merge.
 * workspace_merge: a workspace run it prepared can be delivered automatically (merge.ts of the protocol).
 * plan_step: it keeps the planning sessions of a run, so a correction and the build can go on from them.
 * plan_workspace: as plan_step, for a workspace run.
 * memory: it gives a session whose session.start has `memory` the memory tools, and sends memory.query for them. Only
 * sessions of ticket runs get the field, so it says it only with the capability "ticket".
 */
export function runnerCapabilities({ ticket, reads_keys, lists_tickets, workspace, preflight, install }: CapabilityFacts): string[] {
  return [
    ...(ticket ? ["ticket", ...(reads_keys ? ["ticket_key"] : []), ...(lists_tickets === true ? [reads_keys ? TICKET_LIST_KEYS : TICKET_LIST] : []), TICKET_LOOKUP, LOCAL_COPY_START, REMOTE_BRANCH_START, FORGE_PROTECTION, MERGE, BASE_MERGE, CHANGE_REQUEST_CHECK, REVERT, RESULT_ONLY, MEMORY, FILE_READ, PUSH_BRANCH, RESUME_SESSION, TYPED_TASK, PLAN_STEP] : []),
    "ticket_comment",
    TICKET_COMMENT_RETRY,
    TICKET_COMMENT_MERGE,
    READ_ONLY_PROMPT,
    ...(preflight ? [PREFLIGHT_RUN] : []),
    ...(install === undefined ? [] : [install]),
    ...(ticket && workspace ? ["workspace", WORKSPACE_PICK, WORKSPACE_MERGE, PLAN_WORKSPACE] : []),
  ];
}
