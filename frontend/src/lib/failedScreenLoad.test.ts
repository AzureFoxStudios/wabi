import { describe, expect, test } from 'bun:test';
import { isFailedModuleLoad, startFailedScreenLoadNotice, withoutNotice } from './failedScreenLoad';

describe('a screen that fails to load', () => {
	test('is recognised from each browser\'s wording', () => {
		for (const message of [
			'Failed to fetch dynamically imported module: https://example.test/_app/immutable/chunks/a.js',
			'error loading dynamically imported module: https://example.test/_app/immutable/chunks/a.js',
			'Importing a module script failed.',
			"Failed to load module script: Expected a JavaScript-or-Wasm module script but the server responded with a MIME type of \"text/html\". 'text/html' is not a valid JavaScript MIME type.",
			'Unable to preload CSS for /_app/immutable/assets/a.css'
		]) {
			expect(isFailedModuleLoad(new TypeError(message))).toBe(true);
		}
	});

	test('other errors are left alone', () => {
		expect(isFailedModuleLoad(new Error('Request failed (500)'))).toBe(false);
		expect(isFailedModuleLoad(undefined)).toBe(false);
		expect(isFailedModuleLoad({ message: 'dynamically imported module' })).toBe(false);
	});
});

describe('a part whose loss somebody else takes care of', () => {
	/** What the page tells when these parts get lost: as the build does it, the event first, then the same error. */
	async function told(work: (lose: (address: string) => Promise<never>) => Promise<unknown>): Promise<number> {
		const had = Object.getOwnPropertyDescriptor(globalThis, 'window');
		const page = new EventTarget();
		Object.defineProperty(globalThis, 'window', { value: page, configurable: true, writable: true });
		let notices = 0;
		const stop = startFailedScreenLoadNotice(() => { notices++; }, 0);
		try {
			await work(async (address) => {
				const error = new TypeError(`Failed to fetch dynamically imported module: ${address}`);
				page.dispatchEvent(Object.assign(new Event('vite:preloadError'), { payload: error }));
				throw error;
			});
			await new Promise((done) => setTimeout(done, 5));
		} finally {
			stop();
			if (had) Object.defineProperty(globalThis, 'window', had); else delete (globalThis as { window?: unknown }).window;
		}
		return notices;
	}

	test('raises no notice, although the notice listened first', async () => {
		expect(await told((lose) => withoutNotice(() => lose('/a.js')).catch(() => {}))).toBe(0);
		expect(await told((lose) => withoutNotice(async () => (await lose('/a.js') as { default: unknown }).default).catch(() => {}))).toBe(0);
	});

	test('another part that gets lost while it loads is told', async () => {
		expect(await told((lose) => withoutNotice(async () => { await lose('/b.js').catch(() => {}); }))).toBe(1);
	});

	test('and whoever asks without it is told', async () => {
		expect(await told((lose) => lose('/a.js').catch(() => {}))).toBe(1);
	});
});
