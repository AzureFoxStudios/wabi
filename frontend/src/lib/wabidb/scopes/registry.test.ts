import { beforeEach, expect, test } from 'bun:test';

const kept = new Map<string, string>();
Object.assign(globalThis, { localStorage: {
	getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => { kept.set(key, value); }, removeItem: (key: string) => { kept.delete(key); }
} });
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
