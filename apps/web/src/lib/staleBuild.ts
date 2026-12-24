/** When this tab last reloaded itself for a missing file, so it never loops. */
const RELOADED_KEY = 'engram.reloadedAt';
const LOOP_MS = 60_000;

/** A lazy view that could not be fetched, in each browser's words. */
export function isMissingChunk(error: Error): boolean {
  return /dynamically imported module|importing a module script failed|unable to preload css/i.test(error.message);
}

/**
 * A tab left open across an update asks for view files the new build no longer
 * has. Vite reports it before React sees the failure; one reload fetches the
 * new build. Not twice in a minute (the file is really missing then), and not
 * over an open dialog, whose text a reload would lose: those reach the error
 * screen, where "Try again" reloads.
 */
export function reloadOnStaleBuild(reload: () => void = () => window.location.reload()): void {
  window.addEventListener('vite:preloadError', () => {
    if (document.querySelector('[aria-modal="true"]')) return;
    try {
      if (Date.now() - Number(sessionStorage.getItem(RELOADED_KEY) ?? 0) < LOOP_MS) return;
      sessionStorage.setItem(RELOADED_KEY, String(Date.now()));
    } catch {
      return; // Storage is blocked: a loop could not be told apart.
    }
    reload();
  });
}
