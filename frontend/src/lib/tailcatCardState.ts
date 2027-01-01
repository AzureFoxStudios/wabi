/** What the desktop app's private access card shows. */
export type TailcatCardState =
	| 'connected' | 'members_only' | 'error' | 'checking' | 'not_offered' | 'needs_app' | 'not_registered' | 'registered';

/**
 * `refusedStatus` is null while nothing failed, the HTTP status when the server refused the
 * question, and 0 when it failed without one. `connected` means that this window goes through the
 * tunnel, and that comes first: it is true whatever the server answers.
 */
export function tailcatCardState({ info, desktop, connected, refusedStatus = null }: {
	info: { enabled: boolean; registered: boolean } | null;
	desktop: boolean;
	connected: boolean;
	refusedStatus?: number | null;
}): TailcatCardState {
	if (desktop && connected) return 'connected';
	if (refusedStatus === 403) return 'members_only';
	if (refusedStatus != null) return 'error';
	if (info === null) return 'checking';
	if (!info.enabled) return 'not_offered';
	if (!desktop) return 'needs_app';
	return info.registered ? 'registered' : 'not_registered';
}
