/**
 * One yes-or-no setting of the server (`/api/admin/policies/<key>`) as an Admin page shows it. The
 * server decides who may change it and what holds; this only shows it and asks for a change. Only a
 * real `true` reads as on. A read that fails is "not known": off, and the switch is disabled.
 */
import { get, writable, type Readable } from 'svelte/store';
import { passwordWaitOf } from './passwordWait';

export type PolicySwitchState = {
	on: boolean;
	changedBy: number | null;
	changedAt: string | null;
	state: 'loading' | 'ready' | 'error';
};

export type PolicySwitchScope = { server: string; accountId: number | null; role: string | null };

/** `refused`: the server said no, nothing changed. `unsure`: no clear answer. `moved`: another
 *  server or account was chosen meanwhile, so there is nothing to say here. `wrong_password` and a
 *  `wait` (after too many wrong ones, with the sentence to show): nothing was changed. */
export type PolicySaveOutcome = 'saved' | 'refused' | 'unsure' | 'moved' | 'wrong_password' | { wait: string };

export type PolicySwitchDeps = {
	field: string;
	scope: Readable<PolicySwitchScope>;
	load: (scope: PolicySwitchScope) => Promise<{ config?: unknown } | null | undefined>;
	save: (scope: PolicySwitchScope, body: Record<string, boolean>, stillHere: () => boolean, password?: string) => Promise<unknown>;
	/** Calls `onChange` when the server says the setting changed; returns the unsubscribe. */
	changes?: (onChange: () => void) => () => void;
};

const OFF: PolicySwitchState = { on: false, changedBy: null, changedAt: null, state: 'loading' };

export function readPolicySwitch(config: unknown, field: string): Omit<PolicySwitchState, 'state'> {
	const saved = config && typeof config === 'object' ? (config as Record<string, unknown>) : {};
	return {
		on: saved[field] === true,
		changedBy: Number.isSafeInteger(saved.changedBy) ? (saved.changedBy as number) : null,
		changedAt: typeof saved.changedAt === 'string' && saved.changedAt ? saved.changedAt : null
	};
}

const keyOf = (scope: PolicySwitchScope) => JSON.stringify([scope.server, scope.accountId, scope.role]);
const mayRead = (scope: PolicySwitchScope) => Boolean(scope.server) && scope.accountId != null && ['owner', 'admin'].includes(scope.role ?? '');

export function createPolicySwitch(deps: PolicySwitchDeps) {
	let current: PolicySwitchScope | null = null;
	let request = 0;

	const store = writable<PolicySwitchState>(OFF, () => {
		const stop = deps.scope.subscribe((scope) => {
			if (current && keyOf(scope) === keyOf(current)) return;
			current = scope;
			// Another server or account never shows the previous answer.
			store.set(OFF);
			void load();
		});
		const stopChanges = deps.changes?.(() => void load());
		return () => {
			stop();
			stopChanges?.();
			current = null;
			request += 1;
		};
	});

	async function load(): Promise<void> {
		const scope = current;
		const ticket = ++request;
		if (!scope || !mayRead(scope)) return;
		try {
			const answer = await deps.load(scope);
			if (ticket === request) store.set({ ...readPolicySwitch(answer?.config, deps.field), state: 'ready' });
		} catch (error) {
			if (ticket !== request) return;
			console.warn(`[Admin] ${deps.field} could not be loaded:`, error);
			store.set({ ...OFF, state: 'error' });
		}
	}

	return {
		subscribe: store.subscribe,
		refresh: load,
		/** Saves, then shows what the server says holds now, also after a failure. */
		async save(on: boolean, password?: string): Promise<PolicySaveOutcome> {
			const scope = get(deps.scope);
			const stillHere = () => keyOf(get(deps.scope)) === keyOf(scope);
			let outcome: PolicySaveOutcome;
			try {
				await deps.save(scope, { [deps.field]: on }, stillHere, password);
				outcome = 'saved';
			} catch (error) {
				console.warn(`[Admin] ${deps.field} could not be saved:`, error);
				const { status, stage } = (error ?? {}) as { status?: unknown; stage?: unknown };
				const wait = passwordWaitOf(error);
				if (wait) outcome = { wait };
				else if (stage === 'stepup' && status === 401) outcome = 'wrong_password';
				else outcome = typeof status === 'number' && status < 500 ? 'refused' : 'unsure';
			}
			if (!stillHere()) return 'moved';
			await load();
			return outcome;
		}
	};
}
