import { formatLogLine, type LogLevel } from "@brt/protocol";

export function serverLog(level: LogLevel, message: string, runId?: string): void {
  const line = formatLogLine(level, message, runId);
  if (level === "info") console.log(line);
  else if (level === "warn") console.warn(line);
  else console.error(line);
}
