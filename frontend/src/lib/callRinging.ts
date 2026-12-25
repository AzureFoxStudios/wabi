/** A ring attempt is bounded even when the other account has no live socket. */
export const CALL_ANSWER_TIMEOUT_MS = 30_000;
/** How long it rings on the called side. The caller gives up earlier; this is for a call nobody ended here. */
export const INCOMING_RING_LIMIT_MS = 45_000;

/** A call that was declined while the server could not hear it. It may still ring there. */
let unheard: { realm: string | null; userId: string; channelId?: string; at: number } | null = null;

/** `realm` is the server and the account (groupMembership). */
export function declineLater(realm: string | null, userId: string, channelId?: string): void {
	unheard = { realm, userId, channelId, at: Date.now() };
}

/** What the server still has to hear when it says which calls ring. Asked once: a later ring is another call. */
export function takeUnheardDecline(realm: string | null): { userId: string; channelId?: string } | null {
	const call = unheard;
	unheard = null;
	return call && call.realm === realm && Date.now() - call.at < INCOMING_RING_LIMIT_MS ? call : null;
}

export class OutgoingRingDeadline {
	private timer: ReturnType<typeof setTimeout> | null = null;
	private key: string | null = null;

	arm(key: string, onNoAnswer: () => void, timeoutMs = CALL_ANSWER_TIMEOUT_MS): void {
		this.clear();
		this.key = key;
		this.timer = setTimeout(() => {
			if (this.key !== key) return;
			this.timer = null;
			this.key = null;
			onNoAnswer();
		}, timeoutMs);
	}

	clear(key?: string): void {
		if (key && this.key !== key) return;
		if (this.timer) clearTimeout(this.timer);
		this.timer = null;
		this.key = null;
	}
}

export function noAnswerNotice(name: string, group = false): string {
	return group
		? `No answer in ${name}. Members may be offline.`
		: `No answer from ${name}. They may be offline.`;
}
