import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

// Owner answer 39 (2026-12-10): GET /api/addons and GET /api/addons/{id}
// answer only a caller with an account credential. The three plain-fetch
// readers must renew a stale access token before they read it and ask, so a
// remembered session that slept past its 15-minute token still sees its
// add-ons. Read as text so the order is pinned without a browser or a live
// refresh.

const readers = [
	{ file: './addonInventory.ts', start: 'export async function fetchPluginInventory(' },
	{ file: './components/settings/addonDetection.ts', start: 'export async function fetchPluginInventory(' },
	{ file: './addons/loader.ts', start: 'async function fetchAddonManifest(' }
];

function functionBody(file: string, start: string): string {
	const source = readFileSync(new URL(file, import.meta.url), 'utf8');
	const from = source.indexOf(start);
	expect(from).toBeGreaterThanOrEqual(0);
	const end = source.indexOf('\n}\n', from);
	expect(end).toBeGreaterThan(from);
	return source.slice(from, end);
}

describe('add-on inventory readers send a fresh account credential', () => {
	for (const { file, start } of readers) {
		test(`${file} renews the access token before reading it and fetching`, () => {
			const body = functionBody(file, start);
			const renew = body.indexOf('await ensureFreshAccessToken(');
			const read = body.indexOf('getAuthToken(');
			const ask = body.indexOf('fetch(');
			expect(renew).toBeGreaterThanOrEqual(0);
			expect(read).toBeGreaterThan(renew);
			expect(ask).toBeGreaterThan(read);
			const auth = body.indexOf('Authorization:');
			expect(auth).toBeGreaterThan(read);
		});
	}

	test('addonDetection prefers the renewed stored token over the passed one', () => {
		const body = functionBody(
			'./components/settings/addonDetection.ts',
			'export async function fetchPluginInventory('
		);
		expect(body).toMatch(/getAuthToken\(base\)\s*\?\?\s*token/);
	});
});
