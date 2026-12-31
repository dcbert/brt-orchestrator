import type { MemoryMatches, MemoryNodeList } from "@brt/protocol";
import type { InfiniteData, QueryClient } from "@tanstack/react-query";

const isListData = (data: unknown): data is InfiniteData<MemoryNodeList> =>
  typeof data === "object" && data !== null && "pages" in data && Array.isArray(data.pages) && data.pages.every((p: unknown) => typeof p === "object" && p !== null && "nodes" in p);

// A deleted note leaves every cached memory query at once, also the lists of other filters that are not on screen, so
// no view shows its words again while a refetch is slow.
export function forgetMemoryNode(client: QueryClient, id: string): void {
  client.removeQueries({ predicate: (q) => q.queryKey[0] === "memory" && q.queryKey[2] === "node" && q.queryKey[3] === id });
  client.setQueriesData<unknown>({ queryKey: ["memory"] }, (data: unknown) => {
    if (!isListData(data)) return data;
    const has = (n: { id: string }) => n.id === id;
    const removed = data.pages.reduce((sum, page) => sum + page.nodes.filter(has).length + (page.hidden?.filter(has).length ?? 0), 0);
    if (removed === 0) return data;
    // Every page loses one from its total, so the pages still agree and the list does not load again from the start.
    const pages = data.pages.map((page) => ({
      ...page,
      nodes: page.nodes.filter((n) => !has(n)),
      ...(page.hidden ? { hidden: page.hidden.filter((n) => !has(n)) } : {}),
      total: Math.max(0, page.total - removed),
    }));
    return { ...data, pages };
  });
  client.setQueriesData<MemoryMatches>({ queryKey: ["memory-matches"] }, (data) => (data && data.matches.some((m) => m.id === id) ? { ...data, matches: data.matches.filter((m) => m.id !== id) } : data));
}
