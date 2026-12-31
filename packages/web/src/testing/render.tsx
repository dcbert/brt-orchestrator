import type { AutoDeliveryMode, Machine, Run, Settings } from "@brt/protocol";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render } from "@testing-library/react";
import type { ReactNode } from "react";
import { TooltipProvider } from "../components/ui/tooltip.tsx";
import { FeedProvider } from "../feed/react.tsx";
import { createFeedStore } from "../feed/store.ts";
import { fakeNetwork } from "./fixtures.ts";

// Renders `ui` with a feed store that has received the given snapshot.
export function renderWithFeed(ui: ReactNode, snapshot: { runs?: Run[]; machines?: Machine[]; settings?: Settings; mode?: AutoDeliveryMode; ready?: boolean } = {}) {
  const net = fakeNetwork();
  const store = createFeedStore({ url: "ws://x/api/feed", ...net });
  store.start();
  const socket = net.sockets[0];
  if (!socket) throw new Error("no socket");
  act(() => {
    socket.open();
    for (const machine of snapshot.machines ?? []) socket.receive({ type: "machine", machine });
    for (const run of snapshot.runs ?? []) socket.receive({ type: "run", run });
    if (snapshot.settings) socket.receive({ type: "settings", settings: snapshot.settings, ...(snapshot.mode ? { auto_delivery_mode: snapshot.mode } : {}) });
    if (snapshot.ready !== false) socket.receive({ type: "ready" });
  });
  const result = render(
    <QueryClientProvider client={new QueryClient()}>
      <FeedProvider store={store}>
        <TooltipProvider>{ui}</TooltipProvider>
      </FeedProvider>
    </QueryClientProvider>,
  );
  return { ...result, store, socket, net };
}
