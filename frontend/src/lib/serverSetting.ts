/**
 * One setting the server keeps, as the screen shows it. The server's answer is the only truth:
 * until it is here, or when it cannot be read, there is no value, and the control is switched
 * off. A change is shown at once and taken back when the server does not confirm it. A change of
 * server, account or chat drops the old value and every answer still on its way.
 */
import { get, writable, type Readable } from 'svelte/store';

export type ServerSettingState<T> = {
	value: T | null;
	state: 'idle' | 'loading' | 'ready' | 'saving' | 'unavailable';
	saveFailed: boolean;
};

export type ServerSettingDeps<T> = {
	/** What the value belongs to (server, account, chat). Empty: nothing to ask for. */
	scope: Readable<string>;
	/** The server's answer, or null when it is not one this app knows. May throw. */
	load: () => Promise<T | null>;
	save: (value: T) => Promise<T | null>;
};

export type ServerSetting<T> = Readable<ServerSettingState<T>> & {
	save: (value: T) => Promise<boolean>;
	/** The server said that the value of the current scope is now this. */
	heard: (value: T) => void;
	reload: () => Promise<void>;
};

export function createServerSetting<T>(deps: ServerSettingDeps<T>): ServerSetting<T> {
	const idle: ServerSettingState<T> = { value: null, state: 'idle', saveFailed: false };
	let scope = '';
	let ticket = 0;

	const store = writable<ServerSettingState<T>>(idle, () => {
		const stop = deps.scope.subscribe((next) => {
			if (next === scope) return;
			scope = next;
			void reload();
		});
		return () => {
			stop();
			scope = '';
			ticket += 1;
			store.set(idle);
		};
	});

	async function reload(): Promise<void> {
		const mine = ++ticket;
		if (!scope) {
			store.set(idle);
			return;
		}
		store.set({ ...idle, state: 'loading' });
		const value = await deps.load().catch(() => null);
		if (mine !== ticket) return;
		store.set(value === null ? { ...idle, state: 'unavailable' } : { value, state: 'ready', saveFailed: false });
	}

	async function save(value: T): Promise<boolean> {
		const before = get(store);
		if (before.state !== 'ready' || before.value === value) return before.value === value;
		const mine = ++ticket;
		store.set({ value, state: 'saving', saveFailed: false });
		const confirmed = await deps.save(value).catch(() => null);
		if (mine !== ticket) return confirmed !== null;
		store.set(confirmed === null ? { ...before, saveFailed: true } : { value: confirmed, state: 'ready', saveFailed: false });
		return confirmed !== null;
	}

	return {
		subscribe: store.subscribe,
		save,
		heard: (value) => {
			if (!scope) return;
			ticket += 1;
			store.set({ value, state: 'ready', saveFailed: false });
		},
		reload
	};
}
