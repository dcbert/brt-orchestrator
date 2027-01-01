// The chat completions of OpenAI, as far as the login proxy has to know them: which model is asked, and what it cost.

// USD per million tokens.
export type Prices = "free" | { input: number; cached: number; output: number };

export interface ChatRules {
  model: string;
  prices: Prices;
}

// What is sent on. Others can change the price (a service tier, a list of other models, paid tools of the service).
const FIELDS = ["model", "messages", "tools", "tool_choice", "parallel_tool_calls", "stream", "max_completion_tokens", "max_tokens", "temperature", "top_p", "stop", "seed", "presence_penalty", "frequency_penalty", "reasoning_effort"];
const MESSAGE_FIELDS = ["role", "content", "name", "tool_calls", "tool_call_id", "refusal", "reasoning", "reasoning_content", "reasoning_details"];

export const MAX_CHAT_BYTES = 12 * 1024 * 1024;
// A conversation of 256,000 tokens in very short messages has about 125,000 values.
const MAX_VALUES = 200_000;
const MAX_DEPTH = 64;

const object = (value: unknown): Record<string, unknown> | null => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null);

// Whether the parse of this JSON is cheap. What is in a string costs nothing more than its length.
function isPlain(json: Buffer): boolean {
  let depth = 0;
  let values = 0;
  let quoted = false;
  for (let at = 0; at < json.length; at += 1) {
    const byte = json[at];
    if (quoted) {
      if (byte === 0x5c) at += 1;
      else if (byte === 0x22) quoted = false;
    } else if (byte === 0x22) quoted = true;
    else if (byte === 0x7b || byte === 0x5b) {
      if (++depth > MAX_DEPTH || ++values > MAX_VALUES) return false;
    } else if (byte === 0x7d || byte === 0x5d) depth -= 1;
    else if (byte === 0x2c && ++values > MAX_VALUES) return false;
  }
  return true;
}

// The service would fetch every other address itself, also one of its own network or a file.
function contentPart(part: unknown): object | null {
  const { type, text, image_url } = object(part) ?? {};
  if (type === "text" && typeof text === "string") return { type, text };
  const url = object(image_url)?.url;
  return type === "image_url" && typeof url === "string" && /^data:image\/[\w.+-]+;base64,/.test(url) ? { type, image_url: { url } } : null;
}

function chatMessage(message: unknown): object | null {
  const given = object(message);
  if (given === null) return null;
  const out = Object.fromEntries(MESSAGE_FIELDS.flatMap((name) => (given[name] === undefined ? [] : [[name, given[name]]])));
  if (Array.isArray(out.content)) {
    const parts = out.content.map(contentPart);
    return parts.includes(null) ? null : { ...out, content: parts };
  }
  return out.content === undefined || out.content === null || typeof out.content === "string" ? out : null;
}

/**
 * The body of a request as it goes to the service: written again from what was read, so that the service cannot read
 * another model in it. Or why it is refused.
 */
export function chatBody(body: readonly Buffer[], rules: ChatRules): Buffer | string {
  const json = Buffer.concat(body);
  if (!isPlain(json)) return "BRT: the request has too many values, or they are nested too deep";
  let asked: Record<string, unknown> | null;
  try {
    asked = object(JSON.parse(json.toString("utf8")));
  } catch {
    asked = null;
  }
  if (asked === null) return "BRT: the request is not a JSON object";
  if (asked.model !== rules.model) return `BRT: this worker has only the model ${rules.model}`;
  const out = Object.fromEntries(FIELDS.flatMap((name) => (asked[name] === undefined ? [] : [[name, asked[name]]])));
  if (!Array.isArray(out.messages)) return "BRT: the request has no list of messages";
  out.messages = out.messages.map(chatMessage);
  if ((out.messages as unknown[]).includes(null)) return "BRT: a message has content that is no text and no image inside the request";
  if (Array.isArray(out.tools)) out.tools = out.tools.filter((tool) => object(tool)?.type === "function");
  // Without it a stream tells no usage.
  if (out.stream === true) out.stream_options = { include_usage: true };
  return Buffer.from(JSON.stringify(out));
}

export interface ChatUsage {
  input: number;
  // A part of the input.
  cached: number;
  output: number;
  usd: number;
}

const tokens = (value: unknown): number | null => (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null);

/** The usage in an answer or in one event of it. null: there is none that can be true. */
export function chatUsage(answer: unknown, prices: Prices): ChatUsage | null {
  const usage = object(object(answer)?.usage);
  const input = tokens(usage?.prompt_tokens);
  const output = tokens(usage?.completion_tokens);
  if (input === null || output === null || input + output === 0) return null;
  const cached = Math.min(input, tokens(object(usage?.prompt_tokens_details)?.cached_tokens) ?? 0);
  if (prices === "free") return { input, cached, output, usd: 0 };
  return { input, cached, output, usd: ((input - cached) * prices.input + cached * prices.cached + output * prices.output) / 1e6 };
}

/** Tells the usage of an answer once, at its end: some services repeat it in every event, with more tokens each time. */
export function chatReader(prices: Prices, told: (usage: ChatUsage) => void): { event(text: string): void; end(): void } {
  let last: ChatUsage | null = null;
  let done = false;
  const end = () => {
    if (done || last === null) return;
    done = true;
    told(last);
  };
  return {
    event(text) {
      if (text.trim() === "[DONE]") return end();
      if (!text.includes('"usage"')) return;
      try {
        last = chatUsage(JSON.parse(text), prices) ?? last;
      } catch {
        // Not a whole event.
      }
    },
    end,
  };
}

