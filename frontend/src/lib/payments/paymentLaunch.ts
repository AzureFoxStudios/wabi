import { writable } from 'svelte/store';

export type ConversationPaymentSurface = 'payment_request';

export type PendingConversationPaymentLaunch = {
	surface: ConversationPaymentSurface;
	targetUserId: string;
	targetDbUserId: number | null;
	requestedAt: number;
};

export const pendingConversationPaymentLaunch = writable<PendingConversationPaymentLaunch | null>(
	null
);

export function queueConversationPaymentLaunch(params: {
	surface: ConversationPaymentSurface;
	targetUserId: string;
	targetDbUserId?: number | null;
}): void {
	pendingConversationPaymentLaunch.set({
		surface: params.surface,
		targetUserId: params.targetUserId,
		targetDbUserId:
			typeof params.targetDbUserId === 'number' && Number.isFinite(params.targetDbUserId)
				? params.targetDbUserId
				: null,
		requestedAt: Date.now()
	});
}

export function clearConversationPaymentLaunch(): void {
	pendingConversationPaymentLaunch.set(null);
}

export function doesConversationPaymentLaunchMatch(
	launch: PendingConversationPaymentLaunch | null,
	user: { id: string; dbUserId?: number | null } | null | undefined
): boolean {
	if (!launch || !user) return false;
	if (launch.targetUserId === user.id) return true;
	return (
		typeof launch.targetDbUserId === 'number' &&
		typeof user.dbUserId === 'number' &&
		launch.targetDbUserId === user.dbUserId
	);
}

/** A request that waited longer than this opens nothing: the person has gone on to something else. */
const LAUNCH_LASTS_MS = 60_000;

/**
 * What the private chat on screen does about "Request payment" from the People list: open the sheet
 * for this person, wait until the server has said who may ask for money, refuse with a word, or drop
 * a request that is too old.
 */
export function paymentLaunchStep(
	launch: PendingConversationPaymentLaunch | null,
	user: { id: string; dbUserId?: number | null } | null | undefined,
	access: { loaded: boolean; canCreate: boolean },
	now = Date.now()
): 'none' | 'wait' | 'open' | 'refuse' | 'drop' {
	if (!launch) return 'none';
	if (now - launch.requestedAt > LAUNCH_LASTS_MS) return 'drop';
	if (!doesConversationPaymentLaunchMatch(launch, user)) return 'none';
	if (!access.loaded) return 'wait';
	return access.canCreate ? 'open' : 'refuse';
}
