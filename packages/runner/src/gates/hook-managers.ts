/**
 * Environment that tells git hook managers not to install hooks. A setup or gate command runs in a clone whose .git
 * is read-only (sandbox) or guarded (no sandbox), so an installer that writes .git/hooks or .git/config would fail
 * the step or trip the guard. No hook is installed in the clone, so none can run later.
 *
 * Read from package source by a reviewer (husky 4.3.8, husky 9.1.7, simple-git-hooks 2.14.0, the lefthook 2.3.3
 * postinstall.js); nothing was run:
 * - husky 9: HUSKY=0 skips `husky` (install). It writes core.hooksPath .husky/_.
 * - husky 4: HUSKY_SKIP_INSTALL skips the install of its postinstall script. HUSKY_SKIP_HOOKS is a hook-run switch.
 * - simple-git-hooks: SKIP_INSTALL_SIMPLE_GIT_HOOKS skips the install. SKIP_SIMPLE_GIT_HOOKS is a hook-run switch.
 * - lefthook: LEFTHOOK=0 is read by the generated hook script, a hook-run switch only. `lefthook install` (run by the
 *   npm postinstall unless CI is truthy and LEFTHOOK is falsy; setup sets no CI) is not stopped. Its write into .git
 *   fails in the sandbox, or the guard reports it outside it, so it fails closed.
 * Known limits: pre-commit (python) has no switch; yorkie (a husky 4 fork) is probably not covered; husky 5 to 8 are
 * not verified.
 */
export const HOOK_MANAGER_ENV: Readonly<Record<string, string>> = {
  HUSKY: "0",
  HUSKY_SKIP_INSTALL: "1",
  HUSKY_SKIP_HOOKS: "1",
  LEFTHOOK: "0",
  SKIP_INSTALL_SIMPLE_GIT_HOOKS: "1",
  SKIP_SIMPLE_GIT_HOOKS: "1",
};
