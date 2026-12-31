import { Sentence } from "./sentence.tsx";
import { LineLoading } from "./line.tsx";

// The whole page while the server does not answer, or before its first answer.
export function Unreachable({ connecting }: { connecting: boolean }) {
  return (
    <div className="grid h-full place-items-center px-6">
      {connecting ? (
        <LineLoading label="Connecting…" />
      ) : (
        <div className="flex max-w-md flex-col items-center gap-3 text-center">
          <h1 className="text-lead font-bold">Cannot reach the server</h1>
          <Sentence className="text-body text-fg">The orchestrator does not answer. Check that it is running. This page tries again on its own.</Sentence>
          <LineLoading label="Retrying…" className="mt-2" />
        </div>
      )}
    </div>
  );
}
