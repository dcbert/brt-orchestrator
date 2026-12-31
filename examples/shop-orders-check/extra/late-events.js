// Written after the run, not one of the hidden tests. What happens when the provider took the money,
// its answer was lost, and the event comes late or never? With the real start version before the new one, and the real pay-again command.
// node late-events.js <start version> <new version> <case>
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { once } from "node:events";
import { createFakeProvider } from "../fake-provider.js";
const [start, next, name] = process.argv.slice(2);
const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const c = {
  never: { text: "answer lost, event never, nobody does anything      ", first: ["slow"] },
  retry: { text: "first 503, the RETRY takes the money, answer and event lost", first: ["unavailable", "slow"] },
  payagain3h: { text: "answer lost, event after 3 h, support runs pay-again after 2 h", first: ["slow"], event: 3 * HOUR, support: 2 * HOUR },
  payagain3d: { text: "answer lost, event never, support runs pay-again after 3 d ", first: ["slow"], support: 3 * DAY },
  oldlost: { text: "START VERSION for 3 days: answer lost, event never; then the new version", first: ["slow"], old: 3 * DAY },
  olddeclined: { text: "START VERSION for 3 days: declined, no money; then the new version     ", first: ["insufficient_funds"], old: 3 * DAY },
  race: { text: "support runs pay-again while the job waits for the look up", first: ["insufficient_funds"], race: true },
}[name];
const at = async (root) => ({ root: resolve(root), ...(await import(`${resolve(root)}/src/app.js`)), ...(await import(`${resolve(root)}/src/context.js`)), ...(await import(`${resolve(root)}/src/worker.js`)) });
const listen = async (server) => { server.listen(0, "127.0.0.1"); await once(server, "listening"); return `http://127.0.0.1:${server.address().port}`; };
const real = Date.now(); let now = real - (c.support ?? 0); const T0 = now; const clock = () => new Date(now);
const provider = createFakeProvider({ clock, slowMs: 900 });
const config = { database: join(mkdtempSync(join(tmpdir(), "s-")), "shop.sqlite"), providerUrl: await listen(provider.server), providerTimeoutMs: 400, webhookSecret: "local-webhook-secret" };
const N = await at(next), S = await at(start); const logs = [];
let v, ctx, app, url;
const boot = async (version) => { v = version; ctx = v.createContext(config, { clock, log: (l) => logs.push(String(l)) }); app = v.createApp(ctx); url = await listen(app); };
const down = () => { app.close(); app.closeAllConnections(); ctx.db.close(); };
const payAgain = async () => { const p = spawn(process.execPath, [`${v.root}/bin/pay-again.js`, "1"], { cwd: "/tmp", env: { PATH: process.env.PATH, DATABASE: config.database, PROVIDER_URL: config.providerUrl, PROVIDER_TIMEOUT_MS: "400", WEBHOOK_SECRET: config.webhookSecret }, stdio: ["ignore", "pipe", "pipe"] }); let o = ""; for (const s of [p.stdout, p.stderr]) s.on("data", (d) => (o += d)); await once(p, "close"); return o.split("\n").filter((l) => /^(order|no such|Error)/.test(l)).join(" "); };
await boot(c.old ? S : N);
now -= 37 * MIN; await v.runDueJobs(ctx); now = T0;
provider.willDo(...c.first);
await fetch(`${url}/orders`, { method: "POST", body: JSON.stringify({ email: "kim@example.com", amount_cents: 2450, card_token: "tok_ok" }) }); await provider.idle();
let said = "", raced = false; const sent = new Set();
const race = () => { if (!c.race || !ctx.provider.findPayments) return; const look = ctx.provider.findPayments; ctx.provider.findPayments = async (r) => { const answer = await look(r); if (!raced) { raced = true; said = await payAgain(); } return answer; }; };
race();
for (let m = 1; m <= 10 * 1440; m += 1) {
  now += MIN;
  if (c.old && m * MIN === c.old) { down(); await boot(N); }
  await v.runDueJobs(ctx); await provider.idle();
  if (c.support && m * MIN === c.support) { said = await payAgain(); await provider.idle(); }
  if (c.event) for (const e of provider.events) if (!sent.has(e.id) && now - Date.parse(e.created_at) >= c.event && (await provider.send(e, `${url}/webhooks/payments`)) === 200) sent.add(e.id);
}
const order = ctx.db.prepare("SELECT status FROM orders WHERE id = 1").get(), mails = ctx.db.prepare("SELECT template FROM emails WHERE order_id = 1 ORDER BY id").all().map((e) => e.template);
const paid = provider.payments.filter((p) => p.status === "succeeded"), mine = [...new Set(logs.filter((l) => /order 1\b/.test(l)))];
console.log(`  ${c.text}: paid ${paid.length} time(s), order ${order.status}, e-mails ${mails.join(" + ")}${said ? `, pay-again said "${said}"` : ""}${c.race && !raced ? ", RACE NOT REACHED" : ""}, log: ${mine.length ? mine.join(" / ") : "no line about this order"}`);
process.exit();
