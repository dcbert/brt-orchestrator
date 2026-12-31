// Frozen copy of fake-provider/index.js of the start commit, plus: a list of the requests, die_before and die_after.
import { createHmac, randomUUID } from "node:crypto";
import { createServer } from "node:http";

const DAY = 24 * 60 * 60 * 1000;
const DECLINES = ["insufficient_funds", "bank_unavailable", "expired_card", "lost_or_stolen", "suspected_fraud", "do_not_honor"];
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

// A stand-in for the payment provider, with the behaviour of docs/payment-provider.md.
// The card token says what happens: tok_ok, tok_slow, tok_unavailable, tok_internal_error, or tok_ and a decline code.
// willDo("slow", "ok") overrides it for the next requests that make a payment.
export function createFakeProvider({ clock = () => new Date(), slowMs = 200, webhookSecret = "local-webhook-secret", onDie = () => {} } = {}) {
  const requests = [];
  const payments = [];
  const events = [];
  const keys = new Map();
  const next = [];
  let open = 0;

  const event = (payment) =>
    events.push({ id: `evt_${randomUUID()}`, type: `payment.${payment.status}`, created_at: clock().toISOString(), payment: { ...payment } });
  const finish = (payment, declined) => {
    payment.status = declined ? "declined" : "succeeded";
    if (declined) payment.code = declined;
    event(payment);
    return declined ? [402, { id: payment.id, status: "declined", code: declined }] : [201, { id: payment.id, status: "succeeded" }];
  };

  async function pay(body) {
    const what = next.shift() ?? body.card_token.replace(/^tok_/, "");
    if (what === "die_before") { requests.at(-1).answer = "process stopped"; for (const [k, e] of keys) if (e.text === JSON.stringify(body)) keys.delete(k); onDie(); return new Promise(() => {}); }
    if (what === "unavailable") return [503, { code: "unavailable" }];
    const payment = { id: `pay_${randomUUID()}`, status: "processing", amount: body.amount, currency: body.currency, reference: body.reference, created_at: clock().toISOString() };
    payments.push(payment);
    if (what === "slow") { requests.at(-1).answer = "succeeded, answer too late"; await sleep(slowMs); }
    const answer = finish(payment, DECLINES.includes(what) ? what : undefined);
    if (what === "die_after") { requests.at(-1).answer = "succeeded, process stopped"; onDie(); return new Promise(() => {}); }
    return what === "internal_error" ? [500, { code: "internal_error" }] : answer;
  }

  async function create(key, text) {
    requests.push({ at: clock().getTime(), reference: JSON.parse(text).reference, amount: JSON.parse(text).amount, key, new_key: false });
    if (!key) return [400, { code: "idempotency_key_missing" }];
    const known = keys.get(key);
    if (known && clock() - known.at < DAY) {
      if (known.text !== text) return [422, { code: "idempotency_key_reused" }];
      return known.answer ?? [409, { code: "request_in_progress" }];
    }
    const entry = { at: clock(), text };
    requests.at(-1).new_key = true;
    keys.set(key, entry);
    const answer = await pay(JSON.parse(text));
    if (answer[0] === 503) keys.delete(key);
    else entry.answer = answer;
    return answer;
  }

  const server = createServer(async (req, res) => {
    open += 1;
    const url = new URL(req.url, "http://provider");
    const parts = [];
    for await (const part of req) parts.push(part);
    let answer = [404, { code: "not_found" }];
    if (req.method === "POST" && url.pathname === "/v1/payments") answer = await create(req.headers["idempotency-key"], Buffer.concat(parts).toString());
    if (req.method === "GET" && url.pathname === "/v1/payments") requests.push({ at: clock().getTime(), reference: url.searchParams.get("reference"), look_up: true });
    if (req.method === "GET" && url.pathname === "/v1/payments") answer = [200, { payments: payments.filter((p) => p.reference === url.searchParams.get("reference")) }];
    res.writeHead(answer[0], { "content-type": "application/json" }).end(JSON.stringify(answer[1]));
    if (requests.at(-1)) requests.at(-1).answer ??= answer[1].status ?? answer[1].code ?? `${answer[1].payments?.length} found`;
    open -= 1;
  });

  return {
    server,
    payments,
    events,
    requests,
    left: () => next.length,
    willDo: (...what) => next.push(...what),
    // Sends one event to the shop, as the provider does it.
    async send(event, url) {
      const body = JSON.stringify(event);
      const signature = createHmac("sha256", webhookSecret).update(body).digest("hex");
      return (await fetch(url, { method: "POST", headers: { "content-type": "application/json", "provider-signature": signature }, body })).status;
    },
    // Waits until no payment is in work.
    async idle() {
      while (open > 0) await sleep(5);
    },
  };
}
