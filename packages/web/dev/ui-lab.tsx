import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import "../src/styles.css";
import { Alert, AlertDescription } from "../src/components/ui/alert.tsx";
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "../src/components/ui/alert-dialog.tsx";
import { Badge } from "../src/components/ui/badge.tsx";
import { Button } from "../src/components/ui/button.tsx";
import { Card, CardContent } from "../src/components/ui/card.tsx";
import { Checkbox } from "../src/components/ui/checkbox.tsx";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../src/components/ui/dropdown-menu.tsx";
import { Input } from "../src/components/ui/input.tsx";
import { Label } from "../src/components/ui/label.tsx";
import { NativeSelect, NativeSelectOption } from "../src/components/ui/native-select.tsx";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../src/components/ui/select.tsx";
import { Skeleton } from "../src/components/ui/skeleton.tsx";
import { Switch } from "../src/components/ui/switch.tsx";
import { Table, TableBody, TableCell, TableRow } from "../src/components/ui/table.tsx";
import { Tabs, TabsList, TabsTrigger } from "../src/components/ui/tabs.tsx";
import { Textarea } from "../src/components/ui/textarea.tsx";
import { ToggleGroup, ToggleGroupItem } from "../src/components/ui/toggle-group.tsx";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "../src/components/ui/tooltip.tsx";
import { Dialog } from "../src/ui/shared/Dialog.tsx";
import { DetailPanel } from "../src/components/app/detail-panel.tsx";
import { Suggestion } from "../src/components/app/suggestion.tsx";
import { EmptyState, ListSkeleton } from "../src/components/app/empty-state.tsx";
import { FactList } from "../src/components/app/fact-list.tsx";
import { BigLine, Line, LineLoading } from "../src/components/app/line.tsx";
import { List, ListRow } from "../src/components/app/list.tsx";
import { Logo, LogoSymbol } from "../src/components/app/logo.tsx";
import { Mark, MarkCount, type MarkKind } from "../src/components/app/mark.tsx";
import { Page, PageBody, PageHeader } from "../src/components/app/page.tsx";
import { Section } from "../src/components/app/section.tsx";
import { StatusBadge, type Tone } from "../src/components/app/status-badge.tsx";
import { FilterChip, Toolbar } from "../src/components/app/toolbar.tsx";
import type { Station, StationState } from "../src/line/model.ts";
import { setTheme, useThemeChoice, watchTheme, type ThemeChoice } from "../src/theme.ts";

watchTheme();

// Every primitive in every state, on the surfaces of the app, for a look in the browser and for state checks.
// Query: open=dialog|alert|dropdown|select|tooltip|panel opens that overlay on load.
// The first part shows the shared building blocks of src/components/app (docs/development/ui-design.md).

const open = new URLSearchParams(location.search).get("open");
const variants = ["default", "destructive", "outline", "secondary", "ghost", "link"] as const;

function Lab() {
  const [dialog, setDialog] = useState(open === "dialog");
  return (
    <TooltipProvider>
      <BuildingBlocks />
      <main className="space-y-6 p-6">
        {(["bg-canvas", "bg-surface", "bg-raised"] as const).map((bg) => (
          <section key={bg} className={`space-y-4 rounded-lg border border-line p-5 ${bg}`} data-surface={bg}>
            <h2 className="text-body font-semibold">{bg}</h2>
            <div className="flex flex-wrap items-center gap-2">
              {variants.map((v) => (
                <Button key={v} variant={v} data-lab={`button-${v}`}>
                  {v}
                </Button>
              ))}
              {variants.map((v) => (
                <Button key={v} variant={v} disabled data-lab={`button-${v}-disabled`}>
                  {v}
                </Button>
              ))}
            </div>
            <div className="grid max-w-3xl grid-cols-3 gap-3">
              <Input placeholder="placeholder" data-lab="input" />
              <Input defaultValue="invalid" aria-invalid data-lab="input-invalid" />
              <Input defaultValue="disabled" disabled data-lab="input-disabled" />
              <Textarea placeholder="textarea" data-lab="textarea" />
              <NativeSelect data-lab="native-select" wrapperClassName="w-full self-start">
                <NativeSelectOption>native select</NativeSelectOption>
              </NativeSelect>
              <Select defaultValue="a" {...(open === "select" && bg === "bg-surface" ? { defaultOpen: true } : {})}>
                <SelectTrigger data-lab="select-trigger" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent data-lab="select-content">
                  <SelectItem value="a">Radix select</SelectItem>
                  <SelectItem value="b">Second</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="flex flex-wrap items-center gap-5">
              <Label>
                <Checkbox data-lab="checkbox" /> unchecked
              </Label>
              <Label>
                <Checkbox defaultChecked data-lab="checkbox-checked" /> checked
              </Label>
              <Label>
                <Checkbox disabled data-lab="checkbox-disabled" /> disabled
              </Label>
              <Label>
                <Switch data-lab="switch" /> off
              </Label>
              <Label>
                <Switch defaultChecked data-lab="switch-on" /> on
              </Label>
              <ToggleGroup type="single" defaultValue="a" variant="outline" data-lab="toggle-group">
                <ToggleGroupItem value="a">One</ToggleGroupItem>
                <ToggleGroupItem value="b">Two</ToggleGroupItem>
              </ToggleGroup>
              <Tabs defaultValue="a">
                <TabsList>
                  <TabsTrigger value="a" data-lab="tab-active">
                    Active
                  </TabsTrigger>
                  <TabsTrigger value="b" data-lab="tab">
                    Other
                  </TabsTrigger>
                </TabsList>
              </Tabs>
              {(["default", "secondary", "destructive", "outline"] as const).map((v) => (
                <Badge key={v} variant={v}>
                  {v}
                </Badge>
              ))}
            </div>
            <div className="flex flex-wrap items-start gap-4">
              <Tooltip {...(open === "tooltip" && bg === "bg-surface" ? { defaultOpen: true } : {})}>
                <TooltipTrigger asChild>
                  <Button variant="outline" data-lab="tooltip-trigger">
                    Tooltip
                  </Button>
                </TooltipTrigger>
                <TooltipContent data-lab="tooltip-content">A tooltip on the raised surface</TooltipContent>
              </Tooltip>
              <DropdownMenu {...(open === "dropdown" && bg === "bg-surface" ? { defaultOpen: true } : {})}>
                <DropdownMenuTrigger asChild>
                  <Button variant="outline">Menu</Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent data-lab="dropdown-content">
                  <DropdownMenuItem>First</DropdownMenuItem>
                  <DropdownMenuItem variant="destructive">Remove</DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
              <Button variant="outline" onClick={() => setDialog(true)}>
                Dialog
              </Button>
              <Alert variant="destructive" className="w-64">
                <AlertDescription>destructive alert</AlertDescription>
              </Alert>
              <Alert variant="warning" className="w-64">
                <AlertDescription>warning alert</AlertDescription>
              </Alert>
              <Skeleton className="h-8 w-32" />
            </div>
            <Card className="max-w-md py-2">
              <CardContent className="px-2">
                <Table>
                  <TableBody>
                    <TableRow data-lab="row">
                      <TableCell>row</TableCell>
                    </TableRow>
                    <TableRow data-state="selected" data-lab="row-selected">
                      <TableCell>selected row</TableCell>
                    </TableRow>
                  </TableBody>
                </Table>
              </CardContent>
            </Card>
          </section>
        ))}
      </main>
      {dialog && (
        <Dialog title="A dialog" onClose={() => setDialog(false)}>
          <Input placeholder="field" />
        </Dialog>
      )}
      <AlertDialog defaultOpen={open === "alert"}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>An alert dialog</AlertDialogTitle>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </TooltipProvider>
  );
}

const TONES: Tone[] = ["ok", "approved", "active", "waiting", "attention", "danger", "neutral"];
const MARKS: MarkKind[] = ["works", "need", "failed", "approved", "merged", "past", "hold", "back", "none", "todo"];
const line = (...states: StationState[]): Station[] => (["prepare", "build", "check", "review", "you"] as const).map((id, i) => ({ id, state: states[i] ?? "todo" }));
const WORKING = line("past", "works");
const FIX_ROUND = line("past", "works", "back");
const NEEDS = line("past", "past", "past", "past", "need");
const FAILED = line("past", "past", "failed");
const APPROVED = line("past", "past", "past", "past", "approved");
const MERGED = line("past", "past", "none", "past", "merged");

function BuildingBlocks() {
  const [panel, setPanel] = useState(open === "panel");
  const [chips, setChips] = useState(["billing", "Waiting for me"]);
  const theme = useThemeChoice();
  return (
    <Page className="h-auto border-b border-line">
      <PageHeader
        title="Building blocks"
        summary="Page header: a title, one line of summary, the actions on the right."
        actions={
          <>
            <ToggleGroup type="single" variant="outline" size="sm" value={theme} onValueChange={(v) => v && setTheme(v as ThemeChoice)} aria-label="Theme">
              <ToggleGroupItem value="system">System</ToggleGroupItem>
              <ToggleGroupItem value="light">Light</ToggleGroupItem>
              <ToggleGroupItem value="dark">Dark</ToggleGroupItem>
            </ToggleGroup>
            <Button variant="outline">Secondary</Button>
            <Button onClick={() => setPanel(true)} data-lab="open-panel">
              Open the detail panel
            </Button>
          </>
        }
        toolbar={
          <Toolbar label="Filter the lab">
            <Button variant="outline" size="sm">
              Filter
            </Button>
            {chips.map((c) => (
              <FilterChip key={c} label={`Remove the filter ${c}`} onRemove={() => setChips((all) => all.filter((x) => x !== c))}>
                {c}
              </FilterChip>
            ))}
          </Toolbar>
        }
      />
      <PageBody>
        <Section title="Logo">
          <div className="flex flex-wrap items-center gap-8">
            <Logo className="h-10 w-auto" />
            <LogoSymbol className="size-10" />
          </div>
        </Section>
        <Section title="Marks" description="Four meanings have a colour. The rest say where a run stands, without one.">
          <div className="flex flex-wrap gap-x-5 gap-y-2">
            {MARKS.map((k) => (
              <span key={k} className="flex items-center gap-1.5">
                <Mark kind={k} />
                {k}
              </span>
            ))}
            <MarkCount kind="need" n={3} words="need you" />
          </div>
        </Section>
        <Section title="The line">
          <div className="space-y-8">
            <BigLine stations={WORKING} note={(id) => (id === "build" ? "Edits src/report.py" : null)} />
            <BigLine stations={FIX_ROUND} loop="Fix round 2 of 3" />
            <BigLine stations={NEEDS} />
            <BigLine stations={FAILED} />
            <BigLine stations={APPROVED} />
            <BigLine stations={MERGED} />
            <LineLoading label="Loading the run" />
          </div>
        </Section>
        <Section title="List">
          <List aria-label="Runs">
            <ListRow href="#1" title="Add a --csv flag to the report command" time="4m ago">
              <span className="mt-1 flex items-center gap-2 text-body text-muted">
                <Line stations={NEEDS} />
                Needs you
              </span>
            </ListRow>
            <ListRow href="#2" current title="Show the hall name" time="12m ago" action={<Button size="sm" variant="outline">Open</Button>}>
              <span className="mt-1 flex items-center gap-2 text-body text-muted">
                <Line stations={WORKING} />
                Builds
              </span>
            </ListRow>
          </List>
        </Section>
        <Section title="Status badges" description="One tone per meaning. The words carry the state; the colour repeats it.">
          <div className="flex flex-wrap gap-2">
            {TONES.map((t) => (
              <StatusBadge key={t} tone={t}>
                {t}
              </StatusBadge>
            ))}
          </div>
        </Section>
        <Section title="Fact list" description="Label and value rows; the rest behind Show more.">
          <FactList
            className="max-w-lg rounded-lg border border-line bg-surface p-4"
            facts={[
              { label: "Repos", value: <span className="font-mono">billing, website</span> },
              { label: "Slots used by", value: "2 runs" },
            ]}
            more={[
              { label: "Versions", value: <span className="font-mono">runner 0.2.0 · Claude Code 2.4.0</span> },
              { label: "Labels", value: "gpu, linux" },
            ]}
          />
        </Section>
        <Suggestion
          className="max-w-xs"
          advice={{ rule: "cost.no_limit", subject: "ticket runs of billing", text: "This run has no cost limit. 6 finished ticket runs of billing from the last 30 days cost ~$0.80 to ~$4.10 each (estimate).", label: "Set the limit to $9", action: { kind: "set_cost_limit", usd: 9 } }}
          dismissing={false}
          onUse={() => undefined}
          onDismiss={() => undefined}
        />
        <div className="grid grid-cols-2 gap-6">
          <EmptyState title="No machine yet" body="A machine runs the BRT runner. Enrol one to take runs." action={<Button>Enrol a machine</Button>} />
          <ListSkeleton rows={3} label="Loading" />
        </div>
      </PageBody>
      <DetailPanel
        open={panel}
        onOpenChange={setPanel}
        title="atlas"
        header={<StatusBadge tone="ok">Online</StatusBadge>}
        footer={
          <>
            <Button variant="outline" size="sm">
              Drain
            </Button>
            <span className="flex-1" />
            <Button variant="ghost" size="sm">
              Remove
            </Button>
          </>
        }
      >
        <Section title="Work now" level={3}>
          <FactList facts={[{ label: "Slots used by", value: "no run" }]} />
        </Section>
      </DetailPanel>
    </Page>
  );
}

const root = document.getElementById("root");
if (!root) throw new Error("#root is missing");
createRoot(root).render(
  <StrictMode>
    <Lab />
  </StrictMode>,
);
