import { MAX_READ_FILE_LINES, type DiffFile, type FileReadResult } from "@brt/protocol";

// The changed files of the seeded workspace run, long enough to try the whole-file view. All names are made up.

// Replaces `remove` lines from line `at` (1-based) with `add`.
type Edit = { at: number; remove: number; add: string[] };
type MockFile = { path: string; old: string[]; edits: Edit[]; redacted?: number };

function apply(old: readonly string[], edits: readonly Edit[]): string[] {
  const out = [...old];
  for (const e of edits.toReversed()) out.splice(e.at - 1, e.remove, ...e.add);
  return out;
}

// A patch as git writes it, with 3 lines of context. The edits of a file are far enough apart for one hunk each.
function patchOf({ path, old, edits }: MockFile): string {
  let shift = 0;
  const hunks = edits.map((e) => {
    const start = Math.max(1, e.at - 3);
    const before = old.slice(start - 1, e.at - 1);
    const after = old.slice(e.at - 1 + e.remove, e.at - 1 + e.remove + 3);
    const header = `@@ -${old.length === 0 ? 0 : start},${before.length + e.remove + after.length} +${start + shift},${before.length + e.add.length + after.length} @@`;
    shift += e.add.length - e.remove;
    return [header, ...before.map((l) => ` ${l}`), ...old.slice(e.at - 1, e.at - 1 + e.remove).map((l) => `-${l}`), ...e.add.map((l) => `+${l}`), ...after.map((l) => ` ${l}`)].join("\n");
  });
  const from = old.length === 0 ? "new file mode 100644\n--- /dev/null" : `--- a/${path}`;
  return `diff --git a/${path} b/${path}\n${from}\n+++ b/${path}\n${hunks.join("\n")}\n`;
}

const report = (name: string, table: string) => [
  "",
  "",
  `def ${name}_report(rows, currency="EUR"):`,
  `    """Totals of the ${table} table, one line per customer."""`,
  "    totals = {}",
  "    for row in rows:",
  '        if row.currency != currency or row.state == "void":',
  "            continue",
  "        totals[row.customer_id] = totals.get(row.customer_id, 0) + row.amount",
  '    return [{"customer": key, "total": round(value, 2)} for key, value in sorted(totals.items())]',
];
const INVOICES = [
  '"""Reports over the invoices of the billing service."""',
  "",
  "from decimal import Decimal",
  "",
  "from .db import connect",
  ...["draft", "open", "paid", "overdue", "credit", "refund", "monthly", "quarterly", "yearly", "partner", "reseller", "internal", "export", "audit", "tax", "fee", "discount", "deposit", "dispute", "archive", "forecast", "usage", "seat", "storage", "support", "setup", "renewal", "upgrade", "downgrade", "trial", "voucher", "shipping", "late", "penalty", "bonus", "rebate", "currency", "country", "region", "segment", "channel", "campaign", "product", "plan", "addon", "license", "service", "project", "team", "owner", "contact", "address", "payment", "method", "bank", "card", "wallet", "batch", "run", "period"].flatMap((name) => report(name, `${name}_invoices`)),
];
const lineOf = (text: string) => INVOICES.findIndex((l) => l.startsWith(text)) + 1;

const PAGE = [
  'import type { Customer } from "./api";',
  "",
  "type Props = { customer: Customer };",
  "",
  "export function CustomerCard({ customer }: Props) {",
  "  return (",
  '    <section className="card">',
  "      <h2>{customer.id}</h2>",
  "      <dl>",
  "        <dt>Since</dt>",
  "        <dd>{customer.since}</dd>",
  "        <dt>Plan</dt>",
  "        <dd>{customer.plan}</dd>",
  "      </dl>",
  "    </section>",
  "  );",
  "}",
];

const SETTINGS = [
  "service: billing",
  "database:",
  "  host: db.internal",
  "  name: billing",
  "  password: [redacted]",
  "  pool: 5",
  "reports:",
  "  currency: EUR",
  "  page_size: 100",
];

export const MOCK_CHANGES: Record<string, MockFile[]> = {
  billing: [
    {
      path: "src/billing/invoices.py",
      old: INVOICES,
      edits: [
        { at: lineOf("from decimal"), remove: 1, add: ["from decimal import ROUND_HALF_UP, Decimal"] },
        { at: lineOf("def paid_report") + 6, remove: 1, add: ["        totals[row.customer_id] = totals.get(row.customer_id, Decimal(0)) + Decimal(row.amount)"] },
        { at: lineOf("def currency_report"), remove: 1, add: ['def currency_report(rows, currency="EUR", names=None):', "    names = names or {}"] },
        { at: lineOf("def period_report") + 7, remove: 1, add: ['    return [{"customer": names.get(key, key), "total": value.quantize(Decimal("0.01"), ROUND_HALF_UP)} for key, value in sorted(totals.items())]'] },
      ],
    },
    { path: "config/settings.yaml", old: SETTINGS, edits: [{ at: 9, remove: 1, add: ["  page_size: 250", "  customer_names: true"] }], redacted: 2 },
    { path: "tests/test_invoices.py", old: [], edits: [{ at: 1, remove: 0, add: ["from billing.invoices import paid_report", "", "", "def test_paid_report_of_nothing():", "    assert paid_report([]) == []"] }] },
  ],
  web: [{ path: "src/Customer.tsx", old: PAGE, edits: [{ at: 8, remove: 1, add: ["      <h2>{customer.name}</h2>", '      <p className="muted">{customer.id}</p>'] }] }],
};

export function mockDiff(repo: string): { files: DiffFile[]; patch: string } | undefined {
  const changes = MOCK_CHANGES[repo];
  if (changes === undefined) return undefined;
  const files = changes.map((f): DiffFile => ({
    path: f.path,
    status: f.old.length === 0 ? "added" : "modified",
    added: f.edits.reduce((n, e) => n + e.add.length, 0),
    removed: f.edits.reduce((n, e) => n + e.remove, 0),
    binary: false,
  }));
  return { files, patch: changes.map(patchOf).join("") };
}

export function mockFile(repo: string | undefined, path: string, tree: string): FileReadResult {
  const file = MOCK_CHANGES[repo ?? ""]?.find((f) => f.path === path);
  if (file === undefined || file.old.length > MAX_READ_FILE_LINES) return { status: "unavailable", reason: "gone", message: "The workspace of this run is not on the machine any more." };
  const text = (lines: string[]) => `${lines.join("\n")}\n`;
  return { status: "ok", tree, ...(file.old.length === 0 ? {} : { old: text(file.old) }), new: text(apply(file.old, file.edits)), redacted: file.redacted ?? 0 };
}
