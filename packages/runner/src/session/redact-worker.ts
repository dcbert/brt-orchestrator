import { parentPort, workerData } from "node:worker_threads";
import { redactFile } from "./redact.ts";

const { texts, known } = workerData as { texts: string[]; known: string[] };
parentPort?.postMessage("ready");
parentPort?.postMessage(texts.map((text) => redactFile(text, known)));
