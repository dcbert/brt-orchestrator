import { TriangleAlertIcon } from "lucide-react";
import { Component, Suspense, type ReactNode } from "react";
import { EmptyState } from "../../components/app/empty-state.tsx";
import { Button } from "../../components/ui/button.tsx";

type Props = { what: string; fallback: ReactNode; children: ReactNode; reload?: () => void };

// The message of a failed import() of a module: Chromium "Failed to fetch dynamically imported module: <url>",
// Firefox "error loading dynamically imported module: <url>", Safari "Importing a module script failed.", and Vite's
// "Unable to preload CSS for <file>".
const LOAD_FAILED = /dynamically imported module|importing a module script failed|unable to preload css/i;
export const isLoadError = (error: Error): boolean => LOAD_FAILED.test(error.message);

// A part loaded on demand that fails to load (offline, a new build on the server) says so with Try again, and the
// rest of the app stays. Try again loads the page again: the browser keeps a failed import() of a module for the
// life of the document, so trying it again in place fails again (seen in Chromium). Any other error while the part
// renders is a bug: it is named as one, never as a connection problem.
export class LazyBoundary extends Component<Props, { error: Error | null }> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: unknown) {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  componentDidCatch(error: unknown) {
    console.warn(`${this.props.what} failed to load`, error);
  }

  render() {
    const { what, fallback, children, reload = () => window.location.reload() } = this.props;
    const { error } = this.state;
    if (!error) return <Suspense fallback={fallback}>{children}</Suspense>;
    if (!isLoadError(error))
      return (
        <div className="p-6" role="alert">
          <EmptyState
            icon={<TriangleAlertIcon />}
            title={`${what} hit an error`}
            body={<p className="font-mono [overflow-wrap:anywhere]">{error.message || error.name}</p>}
            action={
              <Button type="button" variant="outline" onClick={reload}>
                Reload the page
              </Button>
            }
          />
        </div>
      );
    return (
      <div className="p-6" role="alert">
        <EmptyState
          icon={<TriangleAlertIcon />}
          title={`${what} could not be loaded`}
          body={<p className="[overflow-wrap:anywhere]">{(error.message || "The browser gave no reason").replace(/[^.]$/, "$&.")} Check the connection to the server and try again.</p>}
          action={
            <Button
              type="button"
              variant="outline"
              onClick={reload}
            >
              Try again
            </Button>
          }
        />
      </div>
    );
  }
}
