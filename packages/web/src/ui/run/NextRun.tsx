import { byUrgency, firstForMe, needsYou, needsYouHref, runTitle } from "../../board/model.ts";
import { Button } from "../../components/ui/button.tsx";
import { count } from "../../format.ts";
import { cn } from "../../lib/utils.ts";
import { BOARD_HREF } from "../../route.ts";
import { useOnScreen } from "../evaluate/confirm.tsx";
import { useAuth } from "../shared/useAuth.ts";
import { useFocusScope } from "../shell/useProjectFocus.ts";

// The way on after a decision. The number is the one of the top bar.
export function NextRun({ after }: { after: string }) {
  const { runs } = useFocusScope();
  const { user } = useAuth();
  const waiting = runs.filter((run) => run.id !== after && needsYou(run.state)).sort(byUrgency);
  const next = firstForMe(waiting, user?.id);
  // It can come up under the pointer of the click that decided, and another run can take the place of the one it named.
  const quiet = useOnScreen(`${after} ${next?.id ?? ""}`).props(() => {});
  if (next === undefined)
    return (
      <p className="text-body text-fg" data-testid="next-run">
        Nothing else needs you.{" "}
        <a href={BOARD_HREF} className="font-medium link">
          Open the Board
        </a>
      </p>
    );
  return (
    <Button asChild data-testid="next-run">
      <a href={needsYouHref(next)} {...quiet} className={cn(quiet.className)}>
        Next run that needs you ({count(waiting.length)})<span className="sr-only">: {runTitle(next)}</span>
      </a>
    </Button>
  );
}
