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
 * "Request payment" from the People list, taken up once by the private chat with that person. True where
 * the form should open now. A request that is too old is dropped, whichever chat finds it.
 */
export function takeConversationPaymentLaunch(
	launch: PendingConversationPaymentLaunch | null,
	user: { id: string; dbUserId?: number | null } | null | undefined,
	now = Date.now()
): boolean {
	if (!launch) return false;
	const tooOld = now - launch.requestedAt > LAUNCH_LASTS_MS;
	if (!tooOld && !doesConversationPaymentLaunchMatch(launch, user)) return false;
	clearConversationPaymentLaunch();
	return !tooOld;
}
