import test from "node:test";
import assert from "node:assert/strict";
import { checkDevTools, type DevToolsLike } from "../apps/desktop/src/main/smoke.ts";

// The self-test's DevTools check (smoke.ts): it asks the real window to open DevTools. A packaged
// build must keep them closed; a development run must open them, which proves the check can see them.

/** A web contents whose DevTools open (`opens`) or stay shut (devTools: false) when asked. */
function fakeDevTools(opens: boolean): DevToolsLike & { closed: number } {
  let open = false;
  return {
    closed: 0,
    openDevTools() {
      if (opens) setTimeout(() => (open = true), 20);
    },
    isDevToolsOpened: () => open,
    closeDevTools() {
      this.closed++;
      open = false;
    },
  };
}

test("checkDevTools: a packaged build fails if DevTools open, and passes if they stay closed", async () => {
  await assert.rejects(checkDevTools(fakeDevTools(true), true, { closedForMs: 500 }), /DevTools opened in a packaged build/);
  assert.equal(await checkDevTools(fakeDevTools(false), true, { closedForMs: 200 }), "DevTools stay closed (packaged build)");
});

test("checkDevTools: a development run must be able to open them (so the packaged check can see DevTools at all)", async () => {
  const wc = fakeDevTools(true);
  assert.equal(await checkDevTools(wc, false, { openWithinMs: 2_000 }), "DevTools open in a development run, and close again");
  assert.equal(wc.closed, 1);
  await assert.rejects(checkDevTools(fakeDevTools(false), false, { openWithinMs: 200 }), /would prove nothing/);
});
