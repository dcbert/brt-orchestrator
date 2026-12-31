import { useFeed } from "../feed/react.tsx";
import { machineNames } from "./queue.ts";

// The name of a machine as people read it: the host name, with the id added when another machine has the same one.
export const useMachineName = (id: string | null | undefined): string | undefined =>
  useFeed((s) => (id && s.machines[id] ? machineNames(Object.values(s.machines)).get(id) : undefined));
