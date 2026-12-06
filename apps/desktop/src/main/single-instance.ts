/** The part of Electron's `app` the single-instance rule uses (a test hands in a fake). */
export interface SingleInstanceApp {
  requestSingleInstanceLock(): boolean;
  on(event: "second-instance", listener: () => void): unknown;
  quit(): void;
}

/**
 * Exactly one process owns the credential store and its token refresh. Returns false, and quits,
 * when another process already holds the lock; that process is focused instead. The second launch's
 * command line and working directory are ignored: nothing in it (a flag, a folder) reaches the first.
 */
export function claimSingleInstance(app: SingleInstanceApp, focus: () => void): boolean {
  if (!app.requestSingleInstanceLock()) {
    app.quit();
    return false;
  }
  app.on("second-instance", () => focus());
  return true;
}
