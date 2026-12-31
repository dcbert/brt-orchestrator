import { createContext } from "react";

// true inside a dialog, a sheet or a popover, also for a component that is used on the page too.
export const InLayer = createContext(false);
