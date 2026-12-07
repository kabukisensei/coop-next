/**
 * Wraps an async action so only one runs at a time: a call made while one is in flight does not start
 * another, it gets `whileBusy()` at once. Used for opening a client, so a second Open (a double click,
 * `o` pressed twice) cannot start a second daemon that would replace, and orphan, the first.
 */
export function oneAtATime<T, A extends unknown[] = []>(action: (...args: A) => Promise<T>, whileBusy: () => T): (...args: A) => Promise<T> {
  let running = false;
  return async (...args: A) => {
    if (running) return whileBusy();
    running = true;
    try {
      return await action(...args);
    } finally {
      running = false;
    }
  };
}
