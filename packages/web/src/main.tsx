import "./no-eval.ts";
import { FEED_PATH } from "@brt/protocol";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { feedMayReconnect } from "./auth.ts";
import { FeedProvider } from "./feed/react.tsx";
import { createFeedStore } from "./feed/store.ts";
import { applyCalm } from "./motion.ts";
import { watchTheme } from "./theme.ts";
import { AuthGate } from "./ui/shell/Login.tsx";
import { PageBoundary } from "./ui/shell/PageBoundary.tsx";
import "./styles.css";

applyCalm();
watchTheme();

const scheme = window.location.protocol === "https:" ? "wss" : "ws";
// AuthGate starts the feed once the server accepts the login.
const store = createFeedStore({ url: `${scheme}://${window.location.host}${FEED_PATH}`, beforeReconnect: feedMayReconnect });

const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });

const root = document.getElementById("root");
if (!root) throw new Error("#root is missing");

createRoot(root).render(
  <StrictMode>
    <PageBoundary>
      <QueryClientProvider client={queryClient}>
        <FeedProvider store={store}>
          <AuthGate store={store}>
            <App />
          </AuthGate>
        </FeedProvider>
      </QueryClientProvider>
    </PageBoundary>
  </StrictMode>,
);
