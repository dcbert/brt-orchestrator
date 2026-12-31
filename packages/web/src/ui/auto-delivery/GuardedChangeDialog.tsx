import type { Settings } from "@brt/protocol";
import { useState } from "react";
import { deleteProject, removeProjectMember } from "../../api.ts";
import { memberText, membersText, type GuardedChange } from "../../auto-delivery/projects.ts";
import { DeliberateDialog, RefusalNotice, refusalOf, type Refusal } from "./dialogs.tsx";

// Takes a member that is switched on out of a project, or deletes a project with such a member. Stored at once, not with
// the Save of the form.
export default function GuardedChangeDialog({ change, version, fallbackFocus, onDone, onClose }: { change: GuardedChange; version: number; fallbackFocus: () => HTMLElement | null; onDone: (settings: Settings) => void; onClose: () => void }) {
  const [refusal, setRefusal] = useState<Refusal | null>(null);
  const { project, member, on } = change;
  const expected = member?.name ?? project.name;
  return (
    <DeliberateDialog
      title={member === null ? `Delete the project ${project.name}?` : `Remove ${memberText(member)} from the project ${project.name}?`}
      expected={expected}
      expectedLabel={
        <>
          Type {member === null ? "the project name" : member.scope === "repo" ? "the repo name" : "the workspace name"} <span className="font-mono text-fg">{expected}</span> to confirm
        </>
      }
      confirmLabel={member === null ? "Delete the project" : "Remove it"}
      testId="guarded-change-dialog"
      refusal={refusal && <RefusalNotice refusal={refusal} advice="Reload the settings, then make the change again." />}
      onClose={onClose}
      fallbackFocus={fallbackFocus}
      onConfirm={async (confirm, name) => {
        try {
          onDone(
            member === null
              ? await deleteProject(project.id, { confirm, name, version })
              : await removeProjectMember(project.id, { ...(member.scope === "repo" ? { repo: member.name } : { workspace: member.name }), confirm, name, version }),
          );
        } catch (err) {
          setRefusal(refusalOf(err));
        }
      }}
    >
      <p className="text-fg">
        Automatic delivery is on for {membersText(on)}. Without {member === null ? "this project" : `the project ${project.name}`}, {on.length === 1 ? "its" : "their"} runs no longer need the project's switch, so this can make delivery less strict.
      </p>
      <p>To keep a person in between, switch automatic delivery off for {membersText(on)} first.</p>
      <p>This is stored at once, with your name in the log. Your other changes on this page stay unsaved.</p>
    </DeliberateDialog>
  );
}
