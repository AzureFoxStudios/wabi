/**
 * What the "While closed" switch in Settings › Notifications may say.
 *
 * The browser only knows that it holds a push subscription. Whether alerts really arrive is the
 * server's answer (`POST /api/push/device-status`): it stops sending after a ban, a sign-out, a
 * staff password reset or a restore. So "on" needs both.
 */

/**
 * - `registered` / `not-registered`: the server's answer for this account and this browser.
 * - `older-server`: an older server without the question; the switch keeps its old meaning.
 * - `unknown`: asked, and no usable answer (no network, refused, an error).
 */
export type PushDeviceAnswer = {
	server: 'registered' | 'not-registered' | 'older-server' | 'unknown';
	/** Whether this account may use push at all (guests may not); null when nobody said. */
	eligible: boolean | null;
};

export const NO_PUSH_ANSWER: PushDeviceAnswer = { server: 'unknown', eligible: null };

export function readPushDeviceAnswer(status: number, body: unknown): PushDeviceAnswer {
	if (status === 404 || status === 405) return { server: 'older-server', eligible: null };
	const answer = body as { registered?: unknown; eligible?: unknown } | null;
	if (status !== 200 || typeof answer?.registered !== 'boolean' || typeof answer.eligible !== 'boolean') {
		return NO_PUSH_ANSWER;
	}
	return { server: answer.registered ? 'registered' : 'not-registered', eligible: answer.eligible };
}

export function backgroundPushView(state: { browserSubscribed: boolean } & PushDeviceAnswer): {
	/** Alerts reach this device while the app is closed. */
	on: boolean;
	/** The browser is ready but the server sends nothing here. */
	serverDropped: boolean;
	/** The browser is ready but the server could not be asked. */
	unchecked: boolean;
} {
	const { browserSubscribed, server, eligible } = state;
	return {
		on: browserSubscribed && (server === 'registered' || server === 'older-server'),
		serverDropped: browserSubscribed && server === 'not-registered' && eligible === true,
		unchecked: browserSubscribed && server === 'unknown'
	};
}
