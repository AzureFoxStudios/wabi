/** A ring attempt is bounded even when the other account has no live socket. */
export const CALL_ANSWER_TIMEOUT_MS = 30_000;
/** How long it rings on the called side. The caller gives up earlier; this is for a call nobody ended here. */
export const INCOMING_RING_LIMIT_MS = 45_000;

/** The rings that were declined here, and when. The server can list one of them again when the decline never got there. */
const declined = new Map<string, number>();

/** An older server gives a ring no id, and lists none either. */
export function noteDecline(ringId: string | undefined): void {
	for (const [id, at] of declined) if (Date.now() - at >= INCOMING_RING_LIMIT_MS) declined.delete(id);
	if (ringId) declined.set(ringId, Date.now());
}
export const wasDeclined = (ringId: string | undefined): boolean => !!ringId && declined.has(ringId);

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
