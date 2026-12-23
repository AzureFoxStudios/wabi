import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

/** Wait until an asynchronous check in the page is true.
 * Playwright's waitForFunction must not get such a check: it takes the promise itself for a yes and
 * goes on at once, whatever the check says. (src/lib/browserCheckWaits.test.ts finds that mistake.)
 * A check without `await`, `import()` or a promise can still use waitForFunction.
 * Reads only: never open/sync an editor to make a persistence assertion pass.
 */
export async function waitForState(page, predicate, arg, { timeout = 30000, interval = 50 } = {}) {
    assert(Number.isFinite(timeout) && timeout > 0);
    assert(Number.isFinite(interval) && interval > 0);
    const deadline = performance.now() + timeout;
    const late = new AbortController();
    const end = delay(timeout, 'no answer', { signal: late.signal }).catch(() => undefined);
    let value;
    // A question asked just before the end has no answer either, so the last real one is told too.
    let answer = 'none', answeredAt = performance.now();
    try {
        do {
            // page.evaluate explicitly awaits a returned Promise before serializing.
            const asked = page.evaluate(predicate, arg);
            asked.catch(() => undefined); // it may still fail after the time is up
            value = await Promise.race([asked, end]).catch(error => {
                // The debugging link sometimes loses a promise the page still holds (see runInPage in
                // smoke-shell.mjs). That is no answer, so the page is asked again.
                if (/promise was garbage collected/i.test(error?.message ?? '')) return 'the answer was lost';
                throw error;
            });
            if (value === true) return;
            if (value !== 'no answer') { answer = JSON.stringify(value) ?? String(value); answeredAt = performance.now(); }
            if (performance.now() >= deadline) break;
            await delay(Math.min(interval, deadline - performance.now()));
        } while (performance.now() < deadline);
    } finally { late.abort(); }
    assert.fail(`Asynchronous condition did not become true within ${timeout} ms; last value: ${JSON.stringify(value)}; last answer of the page: ${answer}, ${Math.max(0, Math.round(deadline - answeredAt))} ms before the end; predicate: ${String(predicate)}`);
}

/** Run before browser acceptance so a broken wait cannot create false passes. */
export async function verifyStateWaiter() {
    let attempts = 0;
    await waitForState({ evaluate: async () => ++attempts >= 3 }, () => true, null, { timeout: 1000, interval: 1 });
    assert.equal(attempts, 3);
    await assert.rejects(waitForState({ evaluate: async () => false }, () => false, null, { timeout: 10, interval: 1 }), /did not become true/);
    await assert.rejects(waitForState({ evaluate: () => new Promise(() => {}) }, () => false, null, { timeout: 20, interval: 1 }), /no answer/);
    await assert.rejects(waitForState({ evaluate: async () => { throw new Error('storage read failed'); } }, () => true), /storage read failed/);
}
