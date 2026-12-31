import { useMediaQuery } from "./useMediaQuery.ts";

// From this width a view has the room to show a second thing beside the first one: a full HD window, half of a 4K
// screen, or a 4K screen at 200 %. Under it a detail opens where it is.
export const WIDE = "(min-width: 1680px)";
export const useWide = (): boolean => useMediaQuery(WIDE, false);
