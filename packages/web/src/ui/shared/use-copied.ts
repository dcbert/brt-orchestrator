import { useCallback, useEffect, useState } from "react";

// A page on plain http that is not localhost has no navigator.clipboard, so the older way is tried too.
export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return copySelected(text);
  }
}

function copySelected(text: string): boolean {
  const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const field = document.createElement("textarea");
  field.value = text;
  field.readOnly = true;
  field.setAttribute("aria-hidden", "true");
  field.style.cssText = "position:fixed;top:0;left:0;opacity:0";
  // An open dialog takes the focus back from anything outside it, and can have the focus itself.
  const place = active?.closest('[role="dialog"], [role="alertdialog"]') ?? (active === document.body ? active : active?.parentElement);
  (place ?? document.body).append(field);
  try {
    field.focus({ preventScroll: true });
    field.select();
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    field.remove();
    active?.focus({ preventScroll: true });
  }
}

// Copies a text and says for a moment that it did.
export function useCopied(): [copied: boolean, copy: (text: string) => Promise<void>] {
  const [copies, setCopies] = useState(0);
  useEffect(() => {
    if (copies === 0) return;
    const timer = setTimeout(() => setCopies(0), 1600);
    return () => clearTimeout(timer);
  }, [copies]);
  const copy = useCallback(async (text: string) => {
    const done = await copyText(text);
    setCopies((n) => (done ? n + 1 : 0));
  }, []);
  return [copies > 0, copy];
}
