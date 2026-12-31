import { useContext, type ComponentProps } from "react";
import { InLayer } from "../ui/in-layer.ts";

// A fixed sentence of BRT that explains something: the only text inside the app that a browser may translate. Everything
// else has translate="no" from App.tsx and from the dialogs, so a new place is safe when nobody thinks of it.
// Not in a dialog: a person decides there.
// The key makes a new element for a new text: a late answer of a translator can never be shown for the text after it.
export function Sentence({ children, ...props }: Omit<ComponentProps<"p">, "children" | "translate"> & { children: string }) {
  const inLayer = useContext(InLayer);
  return (
    <p key={children} {...props} translate={inLayer ? undefined : "yes"}>
      {children}
    </p>
  );
}
