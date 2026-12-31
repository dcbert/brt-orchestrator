import { Worker } from "node:worker_threads";
import type { redactFile } from "./redact.ts";

export const REDACT_TIMEOUT_MS = 5_000;

type Redacted = ReturnType<typeof redactFile>;

/**
 * redactFile in a thread of its own, or null when it took too long. The patterns take time linear in the text, but
 * nothing stops a regular expression from inside the thread that runs it, should one of them be slow on some text.
 */
export function redactApart(texts: string[], known: string[], timeoutMs = REDACT_TIMEOUT_MS, script = new URL("./redact-worker.ts", import.meta.url)): Promise<Redacted[] | null> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(script, { workerData: { texts, known } });
    let timer: NodeJS.Timeout | undefined;
    const end = (): void => {
      clearTimeout(timer);
      void worker.terminate();
    };
    worker.on("message", (message: "ready" | Redacted[]) => {
      // The time counts from here: loading the module is not part of it.
      if (message === "ready") return void (timer = setTimeout(() => (end(), resolve(null)), timeoutMs));
      end();
      resolve(message);
    });
    worker.on("error", (error) => (end(), reject(error)));
    worker.on("exit", (code) => reject(new Error(`the redaction thread ended with code ${code}`)));
  });
}
