import { expect, test } from 'bun:test';
import { goOnAfterStop } from './offlineCopy';

function worker() {
	let tell = () => {};
	return { state: 'installing' as ServiceWorkerState, addEventListener: (_: string, run: () => void) => { tell = run; }, turns(state: ServiceWorkerState) { this.state = state; tell(); } };
}
function registration() {
	let found = () => {};
	return { installing: null as ReturnType<typeof worker> | null, addEventListener: (_: string, run: () => void) => { found = run; }, finds(next: ReturnType<typeof worker>) { this.installing = next; found(); } };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

test('a copy the browser stopped half-way is gone on with, and less and less often', async () => {
	const waits: number[] = [];
	const first = registration();
	first.installing = worker(); // the first visit: it is already at it
	// The browser forgets a registration that never had a complete worker, so each try has a new one.
	const tries = [registration(), registration(), registration()];
	for (const next of tries) next.installing = worker();
	let used = 0;
	goOnAfterStop(first as never, async () => tries[used++] as never, async () => 12, (run, ms) => { waits.push(ms); run(); });
	first.installing.turns('redundant');
	await settle();
	tries[0].installing!.turns('redundant');
	await settle();
	tries[1].installing!.turns('redundant');
	await settle();
	expect(used).toBe(3);
	expect(waits).toEqual([15_000, 30_000, 60_000]);
});

test('as long as each try brings something, the next one comes soon', async () => {
	const waits: number[] = [];
	const tries = [registration(), registration(), registration(), registration()];
	for (const next of tries) next.installing = worker();
	let used = 1, files = 0;
	goOnAfterStop(tries[0] as never, async () => tries[used++] as never, async () => (files += 30), (run, ms) => { waits.push(ms); run(); });
	for (const each of tries.slice(0, 3)) { each.installing!.turns('redundant'); await settle(); }
	expect(waits).toEqual([15_000, 15_000, 15_000]);
});

test('no signal while asking again: it is asked once more', async () => {
	const first = registration();
	first.installing = worker();
	let asked = 0;
	goOnAfterStop(first as never, async () => { if (++asked < 3) throw new Error('offline'); return first as never; }, async () => 0, (run) => run());
	first.installing.turns('redundant');
	await settle();
	expect(asked).toBe(3);
});

test('a version that is complete and later replaced by the next one is no failure', async () => {
	const here = registration();
	let again = 0;
	goOnAfterStop(here as never, async () => { again++; return here as never; }, async () => 0, (run) => run());
	const next = worker();
	here.finds(next);
	for (const state of ['installed', 'activating', 'activated', 'redundant'] as const) next.turns(state);
	await settle();
	expect(again).toBe(0);
});
