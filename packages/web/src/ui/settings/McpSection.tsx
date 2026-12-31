import { MAX_COST_LIMIT_USD, MCP_LIMITS, MCP_PATH, MCP_START_DEFAULTS, McpStart, type CreatedMcpToken, type McpToken, type McpTokenList } from "@brt/protocol";
import { useCallback, useEffect, useId, useState, type FormEvent } from "react";
import { createMcpToken, endMcpToken, fetchMcpTokens, HttpError } from "../../api.ts";
import { agoLong } from "../../format.ts";
import { useNow } from "../../feed/react.tsx";
import { Sentence } from "../../components/app/sentence.tsx";
import { List } from "../../components/app/list.tsx";
import { Mark } from "../../components/app/mark.tsx";
import { Section } from "../../components/app/section.tsx";
import { IsolatedText } from "../../components/app/untrusted.tsx";
import { Disclosure } from "../../components/app/disclosure.tsx";
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "../../components/ui/alert-dialog.tsx";
import { useUnsentText } from "../../unsent-text.ts";
import { Button } from "../../components/ui/button.tsx";
import { Input } from "../../components/ui/input.tsx";
import { Label } from "../../components/ui/label.tsx";
import { Switch } from "../../components/ui/switch.tsx";
import { Skeleton } from "../../components/ui/skeleton.tsx";
import { CopyLine } from "../fleet/Enrol.tsx";
import { useReturnFocus } from "../shared/Dialog.tsx";
import { SpinnerIcon } from "../shared/icons.tsx";
import { Notice } from "../shared/Notice.tsx";

export const addCommand = (origin: string, token: string): string =>
  `claude mcp add --transport http --scope local brt ${origin}${MCP_PATH} --header "Authorization: Bearer ${token}"`;

// Single quotes: the shell passes the name of the variable on, and Claude Code reads it when it connects.
export const addCommandByVariable = (origin: string): string =>
  `claude mcp add --transport http --scope local brt ${origin}${MCP_PATH} --header 'Authorization: Bearer \${BRT_MCP_TOKEN}'`;

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

// The tokens of the logged-in person. Every action here is sent at once, not with "Save settings".
export function McpSection() {
  const [list, setList] = useState<McpTokenList | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [made, setMade] = useState<CreatedMcpToken | null>(null);
  const [ending, setEnding] = useState<McpToken | null>(null);

  const load = useCallback(async () => {
    try {
      setList(await fetchMcpTokens());
      setLoadError(null);
    } catch (err) {
      setLoadError(err instanceof HttpError && err.status === 404 ? "This server is older than the page and has no MCP tokens. Update the server." : message(err));
    }
  }, []);
  useEffect(() => void load(), [load]);

  return (
    <Section title="Claude Code" description="Ask from a terminal what waits for you, or start a run. A token of this page can never approve, deliver or merge.">
      {loadError !== null && <Notice>{loadError}</Notice>}
      {list === null && loadError === null && <Skeleton className="h-8 w-full" aria-label="Loading" />}
      {list !== null && !list.available && (
        <Notice tone="warning" live={false}>
          {list.reason}
        </Notice>
      )}
      {list !== null && (list.available || list.tokens.length > 0) && (
        <div className="mt-6 space-y-6 first:mt-0">
          {!list.available ? null : made !== null ? (
            <Made made={made} onDone={() => setMade(null)} />
          ) : (
            <NewToken
              full={list.tokens.length >= MCP_LIMITS.tokensPerUser}
              onMade={(next) => {
                setMade(next);
                void load();
              }}
            />
          )}
          <Tokens tokens={list.tokens} onEnd={setEnding} />
        </div>
      )}
      {ending !== null && (
        <EndDialog
          token={ending}
          onClose={() => setEnding(null)}
          onEnded={() => {
            setEnding(null);
            if (made?.record.id === ending.id) setMade(null);
            void load();
          }}
        />
      )}
    </Section>
  );
}

function NewToken({ full, onMade }: { full: boolean; onMade: (made: CreatedMcpToken) => void }) {
  const id = useId();
  const [name, setName] = useState("");
  useUnsentText(name.trim() !== "");
  const [starts, setStarts] = useState(false);
  const [perHour, setPerHour] = useState(String(MCP_START_DEFAULTS.runs_per_hour));
  const [cost, setCost] = useState(String(MCP_START_DEFAULTS.max_cost_usd));
  const start = starts ? McpStart.safeParse({ runs_per_hour: Number(perHour), max_cost_usd: Number(cost) }) : undefined;
  const ready = !full && name.trim() !== "" && start?.success !== false;
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (sending || !ready) return;
    setSending(true);
    setError(null);
    try {
      onMade(await createMcpToken({ name: name.trim(), ...(start?.success ? { start: start.data } : {}) }));
      setName("");
      setStarts(false);
    } catch (err) {
      setError(message(err));
    } finally {
      setSending(false);
    }
  };
  return (
    <form onSubmit={submit} className="space-y-3">
      <div>
        <Label htmlFor={`${id}-name`} className="mb-2 text-body text-muted">
          Name of the new token
        </Label>
        <div className="flex gap-2 max-sm:flex-col">
          <Input id={`${id}-name`} value={name} maxLength={MCP_LIMITS.name} onChange={(e) => setName(e.target.value)} placeholder="my laptop" autoComplete="off" className="sm:max-w-xs" />
          <Button type="submit" disabled={sending || !ready}>
            {sending && <SpinnerIcon size={14} />}
            Make token
          </Button>
        </div>
      </div>
      <div className="flex items-start gap-3">
        <Switch id={`${id}-starts`} checked={starts} onCheckedChange={setStarts} aria-describedby={`${id}-starts-help`} className="mt-0.5" />
        <div>
          <Label htmlFor={`${id}-starts`} className="text-body">
            May start runs
          </Label>
          <Sentence id={`${id}-starts-help`} className="text-body text-muted">
            Runs start at once and cost money. Nothing is delivered until a person approves it.
          </Sentence>
        </div>
      </div>
      {starts && (
        <div className="flex flex-wrap gap-3">
          <div>
            <Label htmlFor={`${id}-per-hour`} className="mb-2 text-body text-muted">
              Runs per hour, at most {MCP_LIMITS.runsPerHour}
            </Label>
            <Input id={`${id}-per-hour`} value={perHour} inputMode="numeric" aria-invalid={start?.success === false && start.error.issues.some((i) => i.path[0] === "runs_per_hour")} onChange={(e) => setPerHour(e.target.value)} className="w-28" />
          </div>
          <div>
            <Label htmlFor={`${id}-cost`} className="mb-2 text-body text-muted">
              Cost limit per run in USD
            </Label>
            <Input id={`${id}-cost`} value={cost} inputMode="decimal" aria-invalid={start?.success === false && start.error.issues.some((i) => i.path[0] === "max_cost_usd")} onChange={(e) => setCost(e.target.value)} className="w-28" />
          </div>
        </div>
      )}
      {start?.success === false && (
        <Notice live={false}>
          Give 1 to {MCP_LIMITS.runsPerHour} runs per hour and a cost limit above 0, at most {MAX_COST_LIMIT_USD} USD.
        </Notice>
      )}
      {full && <p className="text-body text-muted">You have {MCP_LIMITS.tokensPerUser} tokens. End one to make a new one.</p>}
      {error && <Notice>{error}</Notice>}
    </form>
  );
}

// The only copy of the token. It is dropped with "Done" and when the page is left.
function Made({ made, onDone }: { made: CreatedMcpToken; onDone: () => void }) {
  const [other, setOther] = useState(false);
  return (
    <div className="space-y-3 rounded-lg border border-line-strong p-4" data-testid="mcp-made">
      <div role="note" className="flex items-start gap-2 text-body">
        <Mark kind="need" className="mt-0.5" />
        <p>
          <span className="font-medium text-fg">Run this now. The token will not be shown again.</span>{" "}
          <span className="text-muted">In a terminal, in the folder where you want to ask. Never on a worker: a run could use the token.</span>
        </p>
      </div>
      <CopyLine text={addCommand(window.location.origin, made.token)} label="Copy the command" />
      <Sentence className="text-body text-muted">
        Claude Code keeps the token in ~/.claude.json. Your shell may keep the command in its history, and other programs on this machine can see it in the process list while it runs.
      </Sentence>
      <Disclosure label="Keep the token out of the command" open={other} onOpenChange={setOther}>
        <div className="space-y-3">
          <Sentence className="text-body text-muted">
            Set BRT_MCP_TOKEN to the token from a safe place, such as your password manager, before you start claude. Claude Code then keeps only the name; a shell of that session can read the variable.
          </Sentence>
          <CopyLine text={made.token} label="Copy the token" />
          <CopyLine text={addCommandByVariable(window.location.origin)} label="Copy the command with the variable" />
        </div>
      </Disclosure>
      <Button type="button" variant="outline" onClick={onDone}>
        Done
      </Button>
    </div>
  );
}

function Tokens({ tokens, onEnd }: { tokens: McpToken[]; onEnd: (token: McpToken) => void }) {
  const now = useNow(60_000);
  if (tokens.length === 0) return <Sentence className="text-body text-muted">No token yet. Make one to connect Claude Code.</Sentence>;
  return (
    <List aria-label="Your tokens">
      {tokens.map((token) => (
        <li key={token.id} className="flex items-center gap-3 py-2">
          <div className="min-w-0 flex-1">
            <p className="text-body font-semibold break-words text-ink">
              <IsolatedText value={token.name} />
            </p>
            <p className="text-body text-muted">
              Made {agoLong(token.created_at, now)} · <span className="font-mono">{token.id}</span> ·{" "}
              {token.start === undefined ? "read only" : `may start ${token.start.runs_per_hour} runs per hour, $${token.start.max_cost_usd} each`}
            </p>
          </div>
          <Button type="button" variant="ghost" size="sm" className="h-8 text-body hover:text-failed" onClick={() => onEnd(token)} aria-label={`End token ${token.name}`}>
            End
          </Button>
        </li>
      ))}
    </List>
  );
}

function EndDialog({ token, onClose, onEnded }: { token: McpToken; onClose: () => void; onEnded: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const returnFocus = useReturnFocus();
  const end = async () => {
    setBusy(true);
    setError(null);
    try {
      await endMcpToken(token.id);
      onEnded();
    } catch (err) {
      // Ended in another tab.
      if (err instanceof HttpError && err.status === 404) return onEnded();
      setError(message(err));
      setBusy(false);
    }
  };
  return (
    <AlertDialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <AlertDialogContent aria-modal="true" onCloseAutoFocus={returnFocus} className="gap-0 rounded-lg border-failed bg-pop p-0 shadow-pop sm:max-w-md">
        <AlertDialogHeader className="border-b border-line px-5 py-3.5 text-left">
          <AlertDialogTitle className="text-title leading-snug break-words">
            End the token <IsolatedText value={token.name} />?
          </AlertDialogTitle>
        </AlertDialogHeader>
        <div className="px-5 py-4">
          <AlertDialogDescription className="text-body leading-relaxed text-muted">It stops working at once. A Claude Code session that uses it can no longer reach BRT.</AlertDialogDescription>
          {error && <Notice className="mt-3">{error}</Notice>}
          <AlertDialogFooter className="mt-5">
            <AlertDialogCancel variant="ghost">Cancel</AlertDialogCancel>
            <Button type="button" variant="destructive" onClick={() => void end()} disabled={busy}>
              {busy && <SpinnerIcon size={14} />}
              End token
            </Button>
          </AlertDialogFooter>
        </div>
      </AlertDialogContent>
    </AlertDialog>
  );
}
