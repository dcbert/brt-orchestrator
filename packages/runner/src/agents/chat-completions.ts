// The chat completions of OpenAI, as far as the login proxy has to know them: which model is asked, and what it cost.

// USD per million tokens.
export type Prices = "free" | { input: number; cached: number; output: number };

export interface ChatRules {
  model: string;
  prices: Prices;
}

// What is sent on. Others can change the price (a service tier, a list of other models, paid tools of the service).
const FIELDS = ["model", "messages", "tools", "tool_choice", "parallel_tool_calls", "stream", "max_completion_tokens", "max_tokens", "temperature", "top_p", "stop", "seed", "presence_penalty", "frequency_penalty", "reasoning_effort", "response_format"];

const object = (value: unknown): Record<string, unknown> | null => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null);

/**
 * The body of a request as it goes to the service: written again from what was read, so that the service cannot read
 * another model in it. Or why it is refused.
 */
export function chatBody(body: readonly Buffer[], rules: ChatRules): Buffer | string {
  let asked: Record<string, unknown> | null;
  try {
    asked = object(JSON.parse(Buffer.concat(body).toString("utf8")));
  } catch {
    asked = null;
  }
  if (asked === null) return "BRT: the request is not a JSON object";
  if (asked.model !== rules.model) return `BRT: this worker has only the model ${rules.model}`;
  const out = Object.fromEntries(FIELDS.flatMap((name) => (asked[name] === undefined ? [] : [[name, asked[name]]])));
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

