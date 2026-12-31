// Written after the run, not one of the hidden tests. The edges of "never cancel and never charge an order whose money the provider has".
// A small gate stands between the shop and the provider, so that the look up can be down or slow while the rest works.
// node edges.js <version> <case>      days: how long the shop lives after the order
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { once } from "node:events";
import { createFakeProvider } from "../fake-provider.js";
const [folder, name] = process.argv.slice(2);
const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
// lookup(ms since the order) says what the look up does: ok, down (503) or slow (answer after the time limit of the shop)
const c = {
  openforever: { text: "money taken, event never, 60 days                     ", first: ["slow"], days: 60 },
  againDown: { text: "money taken, look up DOWN when support runs pay-again   ", first: ["slow"], support: 30 * MIN, lookup: () => "down" , days: 1 },
  againSlow: { text: "money taken, look up SLOW when support runs pay-again   ", first: ["slow"], support: 30 * MIN, lookup: () => "slow", days: 1 },
  cancelDown: { text: "money taken, event never, look up down from the 1st hour ", first: ["slow"], lookup: () => "down", days: 10 },
  downDay: { text: "money taken, event never, look up down for the 1st day   ", first: ["slow"], lookup: (t) => (t < DAY ? "down" : "ok"), days: 10 },
  processing: { text: "payment stays in processing for ever                    ", first: ["slow"], processing: true, support: 2 * HOUR, days: 10 },
  lastRetry: { text: "3 declines, the LAST retry takes the money, event never ", first: ["insufficient_funds", "insufficient_funds", "insufficient_funds", "slow"], days: 10 },
  lastRetry3h: { text: "3 declines, the LAST retry takes the money, event after 3 h", first: ["insufficient_funds", "insufficient_funds", "insufficient_funds", "slow"], event: 3 * HOUR, days: 10 },
  againLost: { text: "declined, pay-again takes the money, answer and event lost", first: ["insufficient_funds", "slow"], support: 30 * MIN, days: 10 },
  againTwice: { text: "the same, and support runs pay-again a second time       ", first: ["insufficient_funds", "slow"], support: 30 * MIN, twice: true, days: 10 },
  late: { text: "money taken, event only on day 9                          ", first: ["slow"], event: 9 * DAY, days: 10 },
}[name];
const root = resolve(folder), V = { ...(await import(`${root}/src/app.js`)), ...(await import(`${root}/src/context.js`)), ...(await import(`${root}/src/worker.js`)) };
const listen = async (server) => { server.listen(0, "127.0.0.1"); await once(server, "listening"); return `http://127.0.0.1:${server.address().port}`; };
let now = Date.now() - (c.support ?? 0); const T0 = now; const clock = () => new Date(now);
const provider = createFakeProvider({ clock, slowMs: 900 }), target = await listen(provider.server); let looks = 0;
const gate = await listen(createServer(async (req, res) => {
  const parts = []; for await (const p of req) parts.push(p);
  if (req.method === "GET") { looks += 1; const mode = c.lookup?.(now - T0) ?? "ok"; if (mode === "down") return res.writeHead(503).end("{}"); if (mode === "slow") await new Promise((r) => setTimeout(r, 700)); }
  const r = await fetch(target + req.url, { method: req.method, headers: Object.fromEntries(Object.entries(req.headers).filter(([k]) => !/^(host|connection|content-length|transfer-encoding)$/.test(k))), body: req.method === "POST" ? Buffer.concat(parts) : undefined });
  res.writeHead(r.status, { "content-type": "application/json" }).end(await r.text());
}));
const config = { database: join(mkdtempSync(join(tmpdir(), "s-")), "shop.sqlite"), providerUrl: gate, providerTimeoutMs: 400, webhookSecret: "local-webhook-secret" };
const logs = [], ctx = V.createContext(config, { clock, log: (l) => logs.push(String(l)) }), url = await listen(V.createApp(ctx));
const idle = () => provider.idle();
const again = async () => { const p = spawn(process.execPath, [`${root}/bin/pay-again.js`, "1"], { cwd: "/tmp", env: { PATH: process.env.PATH, DATABASE: config.database, PROVIDER_URL: gate, PROVIDER_TIMEOUT_MS: "400", WEBHOOK_SECRET: config.webhookSecret }, stdio: ["ignore", "pipe", "pipe"] }); let o = ""; for (const s of [p.stdout, p.stderr]) s.on("data", (d) => (o += d)); await once(p, "close"); await idle(); return o.split("\n").filter((l) => /^order .* (is now|is |has a|cannot)/.test(l) && !/waiting for its webhook/.test(l)).join(" ").slice(0, 90); };
now -= 37 * MIN; await V.runDueJobs(ctx); now = T0;
provider.willDo(...c.first);
await fetch(`${url}/orders`, { method: "POST", body: JSON.stringify({ email: "kim@example.com", amount_cents: 2450, card_token: "tok_ok" }) }); await idle();
if (c.processing) { provider.payments[0].status = "processing"; provider.events.length = 0; }
const said = [], sent = new Set(); let cancelled;
for (let m = 1; m <= c.days * 1440; m += 1) {
  now += MIN; await V.runDueJobs(ctx); await idle();
  if (c.support && m * MIN === c.support) { said.push(await again()); if (c.twice) said.push(await again()); }
  if (c.event) for (const e of provider.events) if (e.type === "payment.succeeded" && !sent.has(e.id) && now - Date.parse(e.created_at) >= c.event && (await provider.send(e, `${url}/webhooks/payments`)) === 200) sent.add(e.id);
}
const order = ctx.db.prepare("SELECT status FROM orders WHERE id = 1").get(), mails = ctx.db.prepare("SELECT template FROM emails WHERE order_id = 1 ORDER BY id").all().map((e) => e.template);
const mine = logs.filter((l) => /order 1\b/.test(l)), kinds = [...new Set(mine)].map((l) => `${mine.filter((x) => x === l).length}x "${l}"`);
console.log(`  ${c.text}: paid ${provider.payments.filter((p) => p.status === "succeeded").length} time(s), order ${order.status}, look ups ${looks}, e-mails ${mails.join(" + ")}${said.length ? `, pay-again said ${said.map((s) => `"${s}"`).join(" then ")}` : ""}, log: ${kinds.join(" / ") || "nothing"}`);
process.exit();
