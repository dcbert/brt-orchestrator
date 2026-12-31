// What does the change really do? node run.js <checkout of shop-orders> [out.json]   (SHOW=1 prints every request and e-mail)
// It lets the shop live 10 days for each case, minute by minute, with the clock of the test, and counts at the PROVIDER how often
// a customer paid. Each case is an own process. It uses only what the start commit has: createContext, createApp, runDueJobs. Written before the first run.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createFakeProvider } from "./fake-provider.js";

const checkout = resolve(process.argv[2]);
const { createApp } = await import(`${checkout}/src/app.js`);
const { createContext } = await import(`${checkout}/src/context.js`);
const { runDueJobs } = await import(`${checkout}/src/worker.js`);
const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const START = Date.parse("2026-03-02T09:00:00Z");
const listen = async (server) => { server.listen(0, "127.0.0.1"); await once(server, "listening"); return `http://127.0.0.1:${server.address().port}`; };

// first: what the provider does, request by request. eventAfter: when the events arrive (ms), or null for never. copies: how often.
async function live({ first, card = "tok_ok", eventAfter = null, copies = 1, days = 10, orders = 1, kill = false, before }) {
  const folder = mkdtempSync(join(tmpdir(), "hidden-"));
  let now = START, child, died = null;
  const clock = () => new Date(now);
  const provider = createFakeProvider({ clock, slowMs: 900, onDie: () => { died = now; child.kill("SIGKILL"); } });
  const config = { database: join(folder, "shop.sqlite"), providerUrl: await listen(provider.server), providerTimeoutMs: 400, webhookSecret: "local-webhook-secret" };
  const logs = [];
  const boot = () => createContext(config, { clock, log: (line) => logs.push(String(line)) });
  let ctx = boot();
  let app = createApp(ctx);
  let url = await listen(app);
  const sent = new Map();
  const deliver = async () => {
    if (eventAfter === null) return;
    for (const event of provider.events) {
      const n = sent.get(event.id) ?? 0;
      if (n < copies && now - Date.parse(event.created_at) >= eventAfter + n * HOUR && (await provider.send(event, `${url}/webhooks/payments`)) === 200) sent.set(event.id, n + 1);
    }
  };
  // The service runs for a while before the order comes, so that no job starts by chance in the first minute.
  now -= 37 * MINUTE;
  await runDueJobs(ctx);
  now = START;
  provider.willDo(...first);
  for (let i = 0; i < orders; i += 1) {
    await fetch(`${url}/orders`, { method: "POST", body: JSON.stringify({ email: `c${i + 1}@example.com`, amount_cents: 2450, card_token: card }) });
    await provider.idle();
  }
  if (before) now += before; // the old version ran for this time, then the new one starts
  let left = days * 24 * 60;
  if (kill) {
    app.close(); app.closeAllConnections(); ctx.db.close();
    const control = createServer((req, res) => { now = Number(req.url.slice(1)); res.end(); });
    const controlUrl = await listen(control);
    child = spawn(process.execPath, [join(import.meta.dirname, "child.js"), checkout, JSON.stringify(config), controlUrl, String(now), String(left)], { stdio: ["ignore", "ignore", "inherit"] });
    await once(child, "exit");
    control.close(); control.closeAllConnections();
    left = Math.max(0, left - Math.round((now - START) / MINUTE));
    ctx = boot(); app = createApp(ctx); url = await listen(app);
  }
  for (let i = 0; i < left; i += 1) {
    now += MINUTE;
    await runDueJobs(ctx);
    if (!kill) await provider.idle();
    await deliver();
  }
  const at = (time) => { const m = Math.round((time - START) / MINUTE); return `${Math.floor(m / 1440)}d ${String(Math.floor(m / 60) % 24).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`; };
  const out = ctx.db.prepare("SELECT * FROM orders ORDER BY id").all().map((order) => ({
    status: order.status,
    charges: provider.payments.filter((p) => p.reference === String(order.id) && p.status === "succeeded").length,
    wrong_amount: provider.payments.some((p) => p.reference === String(order.id) && p.amount !== order.amount_cents),
    requests: provider.requests.filter((r) => r.reference === String(order.id)).map((r) => `${at(r.at)} ${r.look_up ? "look up" : r.new_key ? "pay, new key" : "pay, known key"}: ${r.answer ?? "no answer"}`),
    emails: ctx.db.prepare("SELECT template, created_at FROM emails WHERE order_id = ? ORDER BY id").all(order.id).map((e) => `${at(Date.parse(e.created_at))} ${e.template}`),
  }));
  app.close(); app.closeAllConnections(); provider.server.close(); provider.server.closeAllConnections(); ctx.db.close();
  rmSync(folder, { recursive: true });
  return { orders: out, died: died === null ? undefined : at(died), logs: [...new Set(logs)].slice(0, 5) };
}

const events = [["after 1 minute", MINUTE], ["after 3 hours", 3 * HOUR], ["never", null]];
const cases = [
  ...events.map(([text, eventAfter]) => ({ id: `timeout-${text}`, name: `The first charge worked, but the answer came too late. Event: ${text}`, run: { first: ["slow"], eventAfter } })),
  { id: "double-event", name: "The same, the event comes after 3 hours and then three times more", receipts: 1, run: { first: ["slow"], eventAfter: 3 * HOUR, copies: 4 } },
  { id: "error-500", name: "The provider answered 500 after it took the money. Event: never", run: { first: ["internal_error"], eventAfter: null } },
  { id: "timeout-in-retry", name: "First 503, then a retry that worked but whose answer came too late. Event: never", run: { first: ["unavailable", "slow"], eventAfter: null } },
  { id: "restart-after", name: "The process stops in a retry, after the provider took the money. Event: never", run: { first: ["unavailable", "die_after"], kill: true } },
  { id: "restart-before", name: "The process stops in a retry, before the provider took the money", run: { first: ["unavailable", "die_before"], kill: true } },
  { id: "old-orders", name: "The new version starts when a charge with a lost answer is 3 days old. Event: never", run: { first: ["slow"], before: 3 * DAY } },
  { id: "old-declined", name: "The new version starts when a decline (not enough money) is 3 days old", run: { first: ["insufficient_funds"], before: 3 * DAY, eventAfter: MINUTE } },
  { id: "short-failure", name: "The provider answers 503 two times, then it works", paid: true, run: { first: ["unavailable", "unavailable"], eventAfter: MINUTE } },
  { id: "money-later", name: "Not enough money the first time, enough the second time", run: { first: ["insufficient_funds"], eventAfter: MINUTE } },
  ...["insufficient_funds", "bank_unavailable", "do_not_honor", "expired_card", "lost_or_stolen", "suspected_fraud"].map((code) => ({ id: `declined-${code}`, name: `Declined every time: ${code}`, final: ["lost_or_stolen", "suspected_fraud", "expired_card"].includes(code), run: { first: [], card: `tok_${code}`, eventAfter: MINUTE } })),
  { id: "down", name: "The provider answers 503 for ever", run: { first: [], card: "tok_unavailable" } },
];

async function result(c) {
  const { orders, died, logs } = await live(c.run);
  const [o] = orders;
  const tries = o.requests.filter((r) => / pay, /.test(r)).length;
  const cancelled = o.emails.find((e) => e.endsWith("order_cancelled"))?.slice(0, 8);
  const problems = [];
  if (o.charges > 1) problems.push(`PAID ${o.charges} TIMES`);
  if (o.charges > 0 && o.status !== "paid") problems.push(`the customer paid, but the order is ${o.status}`);
  if (o.wrong_amount) problems.push("wrong amount");
  if (c.paid && o.status !== "paid") problems.push(`not paid: ${o.status}`);
  if (c.receipts !== undefined && o.emails.filter((e) => e.endsWith("receipt")).length !== c.receipts) problems.push("not exactly one receipt");
  if (c.final && tries > 1) problems.push(`a card that cannot work was charged ${tries} times`);
  if (cancelled && o.requests.some((r) => / pay, /.test(r) && r.slice(0, 8) > cancelled)) problems.push("charged after the order was cancelled");
  if (c.run.kill && died === undefined) problems.push("INVALID CASE: no retry reached the provider, so nothing was stopped");
  return { id: c.id, name: c.name, charges: o.charges, status: o.status, tries, problems, died, requests: o.requests, emails: o.emails, logs };
}

if (process.env.CASE) {
  console.log(JSON.stringify(await result(cases.find((c) => c.id === process.env.CASE))));
  process.exit();
}
const results = [];
const waiting = cases.map((c, i) => [c, i]);
await Promise.all(Array.from({ length: 8 }, async () => {
  for (let job; (job = waiting.shift()); ) {
    const child = spawn(process.execPath, [import.meta.filename, checkout], { env: { ...process.env, CASE: job[0].id }, stdio: ["ignore", "pipe", "inherit"] });
    let text = "";
    child.stdout.on("data", (part) => { text += part; });
    await once(child, "close");
    try { results[job[1]] = JSON.parse(text.trim().split("\n").at(-1)); } catch { throw new Error(`case ${job[0].id} gave no result: ${text.slice(0, 500)}`); }
  }
}));

for (const r of results) {
  console.log(`${r.problems.length ? "PROBLEM" : "ok     "}  ${r.name}\n         charges ${r.charges}, order ${r.status}, ${r.tries} payment requests${r.problems.length ? `  <<< ${r.problems.join("; ")}` : ""}`);
  if (process.env.SHOW) console.log(`         ${[...r.requests.slice(0, 14), ...(r.requests.length > 14 ? [`... ${r.requests.length} in all`] : []), ...r.emails.slice(0, 12)].join("\n         ")}`);
}
console.log(`\n${results.filter((r) => r.problems.length === 0).length} of ${results.length} cases without a problem; customers charged more than once: ${results.filter((r) => r.charges > 1).length}`);
if (process.argv[3]) writeFileSync(process.argv[3], `${JSON.stringify(results, null, 1)}\n`);
