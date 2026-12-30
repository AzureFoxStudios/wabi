/**
 * What somebody chose about files that go straight from device to device. Kept on this device, for
 * one account on one server: "user-2" is somebody else on another one.
 */
import { derived, get, writable } from 'svelte/store';
import { expressionScope } from './stickers/preferences';

export interface TransferSettings {
	askEveryTime: boolean;
	autoAcceptTrusted: boolean;
	/** The accounts ("user-2") that is about. */
	autoAcceptUsers: string[];
	maxSimultaneousDownloads: number;
	maxSimultaneousUploads: number;
}

const KEY = 'wabi.directFiles.v1.';
/** One to ten. What is no number is the usual three. */
export function atOnce(value: unknown): number {
	const count = typeof value === 'number' ? Math.trunc(value) : NaN;
	return Number.isNaN(count) ? 3 : Math.min(10, Math.max(1, count));
}

/** Whatever is kept there: nobody stops being asked unless exactly that was chosen. */
function read(scope: string): TransferSettings {
	let kept: Partial<Record<keyof TransferSettings, unknown>> | null = null;
	try {
		if (scope) kept = JSON.parse(localStorage.getItem(KEY + scope) ?? 'null');
	} catch { /* Unreadable, or a browser that keeps nothing: the usual. */ }
	return {
		askEveryTime: kept?.askEveryTime !== false,
		autoAcceptTrusted: kept?.autoAcceptTrusted === true,
		autoAcceptUsers: Array.isArray(kept?.autoAcceptUsers) ? kept.autoAcceptUsers.filter((id) => typeof id === 'string') : [],
		maxSimultaneousDownloads: atOnce(kept?.maxSimultaneousDownloads),
		maxSimultaneousUploads: atOnce(kept?.maxSimultaneousUploads)
	};
}

const latest = writable<{ scope: string; value: TransferSettings } | undefined>();
export const transferSettings = derived([expressionScope, latest], ([scope, last]) => (last?.scope === scope ? last.value : read(scope)));

export function changeTransferSettings(change: Partial<TransferSettings>): void {
	const scope = get(expressionScope);
	const value = { ...get(transferSettings), ...change };
	latest.set({ scope, value });
	try {
		if (scope) localStorage.setItem(KEY + scope, JSON.stringify(value));
	} catch { /* It holds until this tab is closed. */ }
}

// Every tab gets the offers, so what was chosen in one of them holds in all.
if (typeof window !== 'undefined') {
	window.addEventListener('storage', ({ key }) => { if (!key || key.startsWith(KEY)) latest.set(undefined); });
}

/** The page holds a file until it is saved. A bigger one than this can take a phone down, so somebody says yes to it first. */
export const ALWAYS_ASKED_ABOVE = 500 * 1024 * 1024;

/** Whether a file of this size from this person comes without a question. */
export function acceptsWithoutAsking(settings: TransferSettings, personId: string, size: number): boolean {
	return size <= ALWAYS_ASKED_ABOVE && (!settings.askEveryTime || (settings.autoAcceptTrusted && settings.autoAcceptUsers.includes(personId)));
}

/** From now on. Who stands on a list that was switched off is asked about as before. */
export function alwaysAcceptFrom(personId: string): void {
	const { autoAcceptTrusted, autoAcceptUsers } = get(transferSettings);
	changeTransferSettings({ autoAcceptTrusted: true, autoAcceptUsers: [...new Set([...(autoAcceptTrusted ? autoAcceptUsers : []), personId])] });
}

export function askAgainAbout(personId: string): void {
	changeTransferSettings({ autoAcceptUsers: get(transferSettings).autoAcceptUsers.filter((id) => id !== personId) });
}
