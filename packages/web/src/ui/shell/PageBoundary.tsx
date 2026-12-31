import { redactStart } from "@brt/protocol";
import { Component, type ReactNode } from "react";
import { cutText } from "../../auto-delivery/text.ts";
import { Button } from "../../components/ui/button.tsx";

const MESSAGE_MAX = 300;

// The message can hold a part of what the page read: no credential, and not a whole text.
const shownError = (error: Error): string => cutText(redactStart(error.message || error.name).text, MESSAGE_MAX).shown;

type Props = { children: ReactNode; reload?: () => void };

// The last guard: an error that no other part caught shows this page instead of an empty one.
export class PageBoundary extends Component<Props, { error: Error | null }> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: unknown) {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  componentDidCatch(error: unknown) {
    console.error("The page stopped", error);
  }

  // Another address can be fine: Back, a link, or the button below.
  private readonly again = () => this.setState({ error: null });

  componentDidMount() {
    window.addEventListener("hashchange", this.again);
  }

  componentWillUnmount() {
    window.removeEventListener("hashchange", this.again);
  }

  private readonly openBoard = () => {
    window.location.hash = "#/board";
    this.again();
  };

  render() {
    const { children, reload = () => window.location.reload() } = this.props;
    const { error } = this.state;
    if (error === null) return children;
    return (
      <main className="grid h-full place-items-center bg-canvas px-6" role="alert">
        <div className="max-w-md space-y-3 text-center">
          <h1 className="text-lead font-bold">This page stopped because of an error</h1>
          <p className="text-body text-fg">Your runs are not affected: they go on on the server. If you just pressed a button, it may have worked. Reload the page and look before you press it again.</p>
          <p translate="no" className="font-mono text-body text-muted [overflow-wrap:anywhere]">{shownError(error)}</p>
          <div className="flex flex-wrap justify-center gap-2">
            <Button type="button" onClick={reload} autoFocus>
              Reload the page
            </Button>
            <Button type="button" variant="outline" onClick={this.openBoard}>
              Open the Board
            </Button>
          </div>
        </div>
      </main>
    );
  }
}
