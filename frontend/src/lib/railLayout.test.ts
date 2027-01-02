import { beforeEach, expect, mock, test } from 'bun:test';
import { get } from 'svelte/store';

const kept = new Map<string, string>();
Object.assign(globalThis, { localStorage: { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => void kept.set(key, value), removeItem: (key: string) => void kept.delete(key) } });
mock.module('$app/environment', () => ({ browser: false }));
mock.module('$lib/api/utils', () => ({ getApiBase: () => 'https://a.test' }));
let session = 1, account: number | null = 7;
mock.module('$lib/authSession', () => ({ getAuthToken: () => 'key', getStoredDbUserId: () => account, authSessionGeneration: () => session }));
/** What the account holds, and every write to it. */
let holds: Record<string, unknown> | null = null;
let answers = true;
const written: [string, unknown][] = [];
mock.module('./docking/layoutPersistence', () => ({ mergeIntoServerContainer: async (_key: string, slot: string, value: unknown) => { if (!answers) return false; written.push([slot, value]); holds = { ...holds, [slot]: value }; return true; } }));
globalThis.fetch = (async () => answers ? Response.json({ layoutJson: holds && JSON.stringify(holds), updatedAt: 1 }) : new Response('', { status: 502 })) as never;

const { railDensity, railEdge, railLayoutLoaded, navDock } = await import('./layoutStoreStates');
const { loadRailLayout, setRailDensity, setRailSide } = await import('./railLayout');
const saved = () => new Promise((done) => setTimeout(done, 560));

beforeEach(() => { written.length = 0; holds = null; answers = true; railLayoutLoaded.set(false); });

test('what every account got by itself is not a choice: the rail stays beside the channel list', async () => {
	holds = { railSide: 'left', railDensity: 'full' };
	navDock.set('right');
	await loadRailLayout();
	expect(get(railEdge)).toBe('right');
	navDock.set('left');
	expect(get(railEdge)).toBe('left');
});

test('opening Wabi writes nothing, whether the account answers or not', async () => {
	await loadRailLayout();
	answers = false;
	railLayoutLoaded.set(false);
	await loadRailLayout();
	expect(get(railLayoutLoaded)).toBe(false);
	await saved();
	expect(written).toEqual([]);
});

test('a side that was chosen stays, also the left one while the channels are on the right', async () => {
	navDock.set('right');
	setRailSide('left');
	expect(get(railEdge)).toBe('left');
	await saved();
	expect(written.map(([slot]) => slot)).toEqual(['railSide']);
	// Another start, with the account's answer and without it.
	for (answers of [true, false]) {
		await loadRailLayout();
		expect(get(railEdge)).toBe('left');
	}
	answers = true;
	setRailSide('right');
	await saved();
	await loadRailLayout();
	expect(holds).toMatchObject({ railSide: 'right' });
	expect(get(railEdge)).toBe('right');
	navDock.set('left');
});

test('the account’s answer does not undo what was just chosen', async () => {
	holds = { railSide: 'right', railDensity: 'full' };
	setRailDensity('icons-only');
	await loadRailLayout();
	expect(get(railDensity)).toBe('icons-only');
	await saved();
	expect(holds).toMatchObject({ railDensity: 'icons-only' });
});

test('a change that did not get through stays on the page and goes along with the next one', async () => {
	holds = { railSide: 'left', railDensity: 'full' };
	answers = false;
	setRailSide('right');
	await saved();
	answers = true;
	await loadRailLayout();
	expect(get(railEdge)).toBe('right');
	setRailDensity('full');
	await saved();
	expect(holds).toMatchObject({ railSide: 'right', railDensity: 'full' });
});
