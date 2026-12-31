import { get, writable } from 'svelte/store';
import { getPaymentAccess, type PaymentAccessActorStatus, type PaymentAccessPolicy } from '$lib/api';
import { authSessionGeneration, getAuthToken, onAuthSessionCleared } from '$lib/authSession';
import { ensureFreshAccessToken } from '$lib/api/authRefresh';
import { getServerUrl, normalizeServerUrl } from '../serverUrl';
import { paymentAccountKey } from './paymentAccessContract';

export type PaymentAccessSnapshot = {
	loaded: boolean;
	policyEnabled: boolean;
	canCreate: boolean;
	canViewPaymentUi: boolean;
	/** The question is over and nobody answered it. Payments stay hidden, but this is no "no". */
	unanswered: boolean;
};

const NOT_ASKED: PaymentAccessSnapshot = { loaded: false, policyEnabled: false, canCreate: false, canViewPaymentUi: false, unanswered: false };

export const paymentAccessStore = writable<PaymentAccessSnapshot>(NOT_ASKED);

export const DISABLE_CONFIRM_PHRASE = 'DISABLE';

export function canConfirmDisable(acknowledged: boolean, phrase: string): boolean {
	return acknowledged && phrase.trim().toUpperCase() === DISABLE_CONFIRM_PHRASE;
}

export function resolvePaymentAccessSnapshot(
	policy: PaymentAccessPolicy | null,
	token: string | null | undefined,
	actor?: PaymentAccessActorStatus | null
): PaymentAccessSnapshot {
	if (!policy) {
		// 2026-08-27 owner directive: when we cannot CONFIRM payments are
		// enabled, every payment surface stays hidden ("payments disabled ⇒ all
		// payment settings/buttons omitted"). The old fail-open kept buttons
		// visible on servers that never opted in (wabi.chat report).
		return { loaded: true, policyEnabled: false, canCreate: false, canViewPaymentUi: false, unanswered: true };
	}
	const policyEnabled = Boolean(policy.enabled);
	// The current server computes the account gate. Missing actor information
	// cannot grant creation, and an inconsistent actor cannot defeat disable.
	const actorCanCreate = actor?.authenticated === true && actor.blocked === false && actor.canCreate === true;
	return {
		loaded: true,
		policyEnabled,
		canCreate: policyEnabled && policy.allowedRoleNames.length > 0 && Boolean(token) && actorCanCreate,
		canViewPaymentUi: policyEnabled,
		unanswered: false
	};
}

/** Why somebody who wants to ask for money cannot: the key of a sentence, or null where they can. */
export function paymentRefusalKey(access: PaymentAccessSnapshot): string | null {
	if (access.canCreate) return null;
	return access.loaded && !access.unanswered ? 'payment_sheet.cannot_create' : 'payment_sheet.access_unknown';
}

let refreshInFlight: { context: string; promise: Promise<void> } | null = null;
let refreshGeneration = 0;
/** The account the server has answered for. Null while it has not. */
let answeredFor: string | null = null;

function accessContext(): string {
	const server = normalizeServerUrl(getServerUrl());
	return JSON.stringify([server, paymentAccountKey(getAuthToken()), authSessionGeneration(server)]);
}

onAuthSessionCleared(server => {
	if (normalizeServerUrl(server) !== normalizeServerUrl(getServerUrl())) return;
	refreshGeneration += 1;
	refreshInFlight = null;
	answeredFor = null;
	paymentAccessStore.set(NOT_ASKED);
});

export function refreshPaymentAccess(): Promise<void> {
	const context = accessContext();
	if (refreshInFlight?.context === context) return refreshInFlight.promise;
	const generation = ++refreshGeneration;
	answeredFor = null;
	paymentAccessStore.set(NOT_ASKED);
	const promise = (async () => {
		// The server answers this only for an account credential (owner answer
		// 39). Renew an expired access token first; with none, do not ask and
		// keep the fail-closed snapshot (no payment UI).
		await ensureFreshAccessToken(getServerUrl());
		const token = getAuthToken();
		let policy: PaymentAccessPolicy | null = null;
		let actor: PaymentAccessActorStatus | null = null;
		if (token) {
			try {
				const response = await getPaymentAccess(token);
				policy = response.policy || null;
				actor = response.actor || null;
			} catch (error) {
				console.warn('[Payments] Failed to load payment access:', error);
			}
		}
		if (generation !== refreshGeneration || context !== accessContext()) return;
		if (policy) answeredFor = context;
		paymentAccessStore.set(resolvePaymentAccessSnapshot(policy, token, actor));
		refreshInFlight = null;
	})();
	refreshInFlight = { context, promise };
	return promise;
}

/**
 * For what a person reaches for ("/pay", the paper clip, "Request payment"), never for a chat that opens.
 * It asks where the server has not answered for this account yet, so also again after a line that dropped.
 */
export async function askPaymentAccess(): Promise<PaymentAccessSnapshot> {
	if (answeredFor !== accessContext()) await refreshPaymentAccess();
	return get(paymentAccessStore);
}
