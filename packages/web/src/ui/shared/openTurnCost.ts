import { createContext, useContext } from "react";
import { withOpenTurn } from "../../format.ts";
import type { GraphNode } from "../../graph/model.ts";

// False in a terminal run: no cost of it ever comes.
export const CostComes = createContext(true);

// The cost of one agent. A main agent that works is in a turn, which its cost does not hold yet.
export function useOpenTurnCost(node: GraphNode, shown: string | null): string | null {
  const comes = useContext(CostComes);
  return withOpenTurn(shown, comes && node.kind === "session" && node.status === "working", node.costUsdEstimate);
}
