/**
 * How much of the free disk the files of one person can take up (`upload_share`): the owner's one
 * number. The server decides and enforces it (`upload_share.rs`); this reads what it saved the way
 * it does.
 */
export const USUAL_SHARE = 50;

/** The number typed, or null when the server would refuse it. An emptied field holds null or undefined. */
export const shareTyped = (value: unknown): number | null => (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 100 ? value : null);

/** The number as it holds. `damaged`: what was saved makes no sense, so the usual one holds. */
export function readShare(config: unknown): { percent: number; damaged: boolean } {
	const percent = shareTyped((config as { percent?: unknown } | null)?.percent);
	return { percent: percent ?? USUAL_SHARE, damaged: percent === null };
}
