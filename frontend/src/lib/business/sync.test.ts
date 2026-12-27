import { expect, test, afterEach } from 'bun:test';
import {
	businessSyncAvailable
} from './sync';

const originalFetch = globalThis.fetch;
let networkCalls = 0;
afterEach(() => { globalThis.fetch = originalFetch; expect(networkCalls).toBe(0); });

test('businessSyncAvailable defaults to false', async () => {
	const value = await new Promise<boolean>((resolve) => {
		businessSyncAvailable.subscribe((v) => resolve(v ?? false))();
	});
	expect(value).toBe(false);
});
