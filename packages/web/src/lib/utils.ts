import { clsx, type ClassValue } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

// The type scale of styles.css (text-count to text-page) are font sizes, not colours: without this,
// a later text-fg would remove them.
const twMerge = extendTailwindMerge({ extend: { classGroups: { "font-size": [{ text: ["count", "body", "read", "title", "lead", "page"] }] } } });

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}
