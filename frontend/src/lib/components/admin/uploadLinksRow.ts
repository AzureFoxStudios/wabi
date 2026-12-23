/**
 * Admin › Storage: the owner's two settings for file links, as the screen shows them. The server
 * decides (`/api/admin/policies/upload_links`); this only reads its answer and checks what is typed.
 */
export type UploadLinksState = {
	plainLinksWork: boolean;
	linkHours: number;
	bounds: { min: number; max: number; default: number };
	fileState: 'ok' | 'malformed' | 'unreadable';
	/** Requests from apps that are not updated, or from pasted plain links, since `countingSince`. */
	plainRequests: number;
	lastPlainRequestAt: string | null;
	countingSince: string | null;
	changedBy: number | null;
	changedAt: string | null;
};

const text = (value: unknown): string | null => (typeof value === 'string' && value ? value : null);
const whole = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value);

/** Null when the answer is not this setting: an older server, or damage on the way. */
export function readUploadLinks(answer: unknown): UploadLinksState | null {
	const data = answer as Record<string, any> | null;
	const config = data?.config;
	const bounds = data?.linkHoursBounds;
	if (!config || typeof config.plainLinksWork !== 'boolean' || !whole(config.linkHours)) return null;
	if (!whole(bounds?.min) || !whole(bounds?.max) || !whole(bounds?.default)) return null;
	return {
		plainLinksWork: config.plainLinksWork,
		linkHours: config.linkHours,
		bounds: { min: bounds.min, max: bounds.max, default: bounds.default },
		fileState: data!.fileState === 'ok' || data!.fileState === 'malformed' ? data!.fileState : 'unreadable',
		plainRequests: whole(data!.plainLinkRequestsSinceStart) ? data!.plainLinkRequestsSinceStart : 0,
		lastPlainRequestAt: text(data!.lastPlainLinkRequestAt),
		countingSince: text(data!.countingSince),
		changedBy: whole(config.changedBy) ? config.changedBy : null,
		changedAt: text(config.changedAt)
	};
}

/** The number typed for the lifetime, or null when the server would refuse it. */
export function validateLinkHours(input: string | number | null | undefined, bounds: { min: number; max: number }): number | null {
	const typed = String(input ?? '').trim();
	if (!/^\d{1,4}$/.test(typed)) return null;
	const hours = Number(typed);
	return hours >= bounds.min && hours <= bounds.max ? hours : null;
}

/** Opening files further needs the owner's password again; closing them never does. */
export function needsStepUp(now: { plainLinksWork: boolean; linkHours: number }, next: { plainLinksWork?: boolean; linkHours?: number }): boolean {
	return (next.plainLinksWork === true && !now.plainLinksWork) || (next.linkHours !== undefined && next.linkHours > now.linkHours);
}

/** A link has between half of the setting and all of it left. */
export function lifetimeRange(hours: number): { from: number; to: number } {
	return { from: hours / 2, to: hours };
}

export type SaveFailure = 'wrong_password' | 'refused' | 'unsure';

export function saveFailure(error: unknown): SaveFailure {
	const failure = error as { status?: unknown; stage?: unknown } | null;
	if (failure?.stage === 'stepup' && failure.status === 401) return 'wrong_password';
	return typeof failure?.status === 'number' && failure.status < 500 ? 'refused' : 'unsure';
}
