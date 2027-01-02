import { beforeEach, expect, test } from 'bun:test';

const kept = new Map<string, string>();
/** Another window of this browser has written something down. */
let heard: (event: { key: string | null }) => void = () => {};
Object.assign(globalThis, {
	localStorage: {
		getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => { kept.set(key, value); }, removeItem: (key: string) => { kept.delete(key); }
	},
	window: { addEventListener: (event: string, listen: typeof heard) => { if (event === 'storage') heard = listen; } }
});
const { disableScope, enableScope, getScopeState, initScopeRegistry } = await import('./registry');
beforeEach(() => kept.clear());

test('messages are kept for later unless somebody turned that off', () => {
	initScopeRegistry();
	expect(getScopeState('corechat')?.enabled).toBe(true);
	disableScope('corechat');
	initScopeRegistry();
	expect(getScopeState('corechat')?.enabled).toBe(false);
	enableScope('corechat');
	initScopeRegistry();
	expect(getScopeState('corechat')?.enabled).toBe(true);
});

test('a switch that is turned in another window counts here too, at once', () => {
	initScopeRegistry();
	disableScope('corechat');
	const [off] = [...kept].filter(([, value]) => value.includes('corechat') && value.includes('"enabled":false'));
	enableScope('corechat');
	kept.set(off[0], off[1]);
	heard({ key: 'something else' });
	expect(getScopeState('corechat')?.enabled).toBe(true);
	heard({ key: off[0] });
	expect(getScopeState('corechat')?.enabled).toBe(false);
});

test('the old switch stood on "off" for everybody and did nothing: nobody chose that, the rest is carried over', () => {
	kept.set('wabi_scope_state_v1', JSON.stringify([['corechat', { enabled: false, backend: 'indexeddb' }], ['maps', { enabled: true, backend: 'indexeddb' }]]));
	initScopeRegistry();
	expect(getScopeState('corechat')?.enabled).toBe(true);
	expect(getScopeState('maps')?.enabled).toBe(true);
	expect(kept.has('wabi_scope_state_v1')).toBe(false);
	disableScope('corechat');
	initScopeRegistry();
	expect(getScopeState('corechat')?.enabled).toBe(false);
	expect(getScopeState('maps')?.enabled).toBe(true);
});
