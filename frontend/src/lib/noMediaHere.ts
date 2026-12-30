import { get } from 'svelte/store';
import { _ } from './i18n';

/**
 * This page gets no microphone and no camera from the browser, so there is nobody to ask for permission.
 * On plain http it is always so, except on the server's own computer: a home network without https, for
 * example. `message` is ready to show.
 */
export class NoMediaHereError extends Error {
	readonly key: 'calls.no_mic_http' | 'calls.no_mic_browser';

	constructor() {
		const key = globalThis.isSecureContext ? 'calls.no_mic_browser' : 'calls.no_mic_http';
		super(get(_)(key));
		this.name = 'NoMediaHereError';
		this.key = key;
	}
}
