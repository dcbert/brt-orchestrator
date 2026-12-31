import type { ReactNode } from "react";
import { MAX_TASK_TEXT, MAX_TASK_TITLE, SAMPLE_REPO, SAMPLE_TASKS, TYPED_TASK, type Machine } from "@brt/protocol";
import { Sentence } from "../../components/app/sentence.tsx";
import { Button } from "../../components/ui/button.tsx";
import { Input } from "../../components/ui/input.tsx";
import { Label } from "../../components/ui/label.tsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../../components/ui/tabs.tsx";
import { Textarea } from "../../components/ui/textarea.tsx";
import { cn } from "../../lib/utils.ts";

export type TaskSource = "issue" | "typed";

// Why a task cannot be typed for this target, or null.
export function typedRefusal(at: { workspace: boolean; followUp: boolean; machines: readonly Machine[] }): string | null {
  if (at.workspace) return "A typed task is for one repository, not for a whole workspace.";
  if (at.followUp) return "A follow-up run works on the issue of the delivered run.";
  const able = at.machines.some((m) => m.capabilities.includes(TYPED_TASK));
  return at.machines.length > 0 && !able ? "No machine with this repository can run a typed task yet. Update its runner." : null;
}

export const typedTitleProblem = (title: string): string | null =>
  title.trim() === "" ? "Write the title of the task." : title.trim().length > MAX_TASK_TITLE ? `The title has at most ${MAX_TASK_TITLE} characters.` : null;

export function TaskSourceTabs({ value, refusal, issueLabel, onChange, issue, typed }: { value: TaskSource; refusal: string | null; issueLabel: string; onChange: (value: TaskSource) => void; issue: ReactNode; typed: ReactNode }) {
  return (
    <Tabs
      value={value}
      onValueChange={(next) => {
        if (next === "issue" || next === "typed") onChange(next);
      }}
      className="gap-4"
    >
      <TabsList aria-label="Where the task comes from">
        <TabsTrigger value="issue" className="px-3.5">
          {issueLabel}
        </TabsTrigger>
        <TabsTrigger value="typed" className="px-3.5" disabled={refusal !== null} {...(refusal === null ? {} : { "aria-describedby": "typed-refusal" })}>
          Type the task
        </TabsTrigger>
      </TabsList>
      {refusal !== null && (
        <p id="typed-refusal" className="-mt-2 text-body text-muted">
          {refusal}
        </p>
      )}
      <TabsContent value="issue">{issue}</TabsContent>
      <TabsContent value="typed">{typed}</TabsContent>
    </Tabs>
  );
}

export function TypedTaskFields({ repo, title, text, tried, disabled, onTitle, onText }: {
  repo: string;
  title: string;
  text: string;
  tried: boolean;
  disabled: boolean;
  onTitle: (value: string) => void;
  onText: (value: string) => void;
}) {
  const problem = typedTitleProblem(title);
  const wrong = problem !== null && (tried || title.trim() !== "");
  return (
    <div data-testid="typed-task">
      <Sentence className="mb-4 text-body text-muted">BRT asks no tracker and pushes nothing. After you approve, you download the change as one file.</Sentence>
      {repo === SAMPLE_REPO && (
        <div className="mb-4 flex flex-wrap items-center gap-2" data-testid="sample-tasks">
          <span className="text-body text-muted">Example tasks:</span>
          {SAMPLE_TASKS.map((task) => (
            <Button
              key={task.title}
              type="button"
              variant="outline"
              size="sm"
              className="h-auto max-w-full py-1 text-left whitespace-normal"
              onClick={() => {
                onTitle(task.title);
                onText(task.text);
              }}
            >
              {task.title}
            </Button>
          ))}
        </div>
      )}
      <Label htmlFor="new-run-task-title" className="mb-2 text-body text-muted">
        Title
      </Label>
      <Input id="new-run-task-title" value={title} maxLength={MAX_TASK_TITLE} onChange={(e) => onTitle(e.target.value)} placeholder="Add a discount code to the cart" disabled={disabled} required aria-invalid={wrong} aria-describedby="task-title-hint" />
      <span id="task-title-hint" className={cn("mt-1.5 block text-body", wrong ? "text-failed" : "text-muted")}>
        {wrong ? problem : "One line. It names the run, the branch and the commit."}
      </span>
      <Label htmlFor="new-run-task-text" className="mt-4 mb-2 text-body text-muted">
        Text <span className="font-normal">(optional)</span>
      </Label>
      <Textarea id="new-run-task-text" className="min-h-32 resize-y" value={text} maxLength={MAX_TASK_TEXT} onChange={(e) => onText(e.target.value)} placeholder="What must be true when the task is done…" disabled={disabled} />
    </div>
  );
}
