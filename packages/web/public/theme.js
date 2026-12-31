// Sets the theme before the first paint, so a page never flashes in the other one. A file and not an inline script,
// so that a content security policy without 'unsafe-inline' can hold. src/theme.ts has the same rule and follows changes.
(function () {
  var choice = null;
  try {
    choice = window.localStorage.getItem("brt.theme");
  } catch {
    // Storage can be blocked: the theme of the system holds.
  }
  var dark = choice === "dark" || (choice !== "light" && window.matchMedia("(prefers-color-scheme: dark)").matches);
  window.document.documentElement.classList.toggle("dark", dark);
})();
