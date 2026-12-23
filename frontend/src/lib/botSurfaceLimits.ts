/**
 * How much AIs write outside chat (`bot_surface_limits`): the owner's two numbers next to the four
 * for AIs that answer each other (`aiTalk.ts`). The server decides and enforces them
 * (`bot_surface_limits.rs`); these helpers read what it saved the way it does.
 */
export const AI_WORK_LIMITS = [
	{ field: 'forumWaitAfter', usual: 10, max: 100 },
	{ field: 'writesPerMinutePerRoom', usual: 20, max: 600 }
] as const;

export type AiWorkField = (typeof AI_WORK_LIMITS)[number]['field'];
export type AiWorkLimits = Record<AiWorkField, number>;

export const USUAL_WORK_LIMITS: AiWorkLimits = { forumWaitAfter: 10, writesPerMinutePerRoom: 20 };
/** What holds while the settings cannot be read. */
export const STRICT_WORK_LIMITS: AiWorkLimits = { forumWaitAfter: 1, writesPerMinutePerRoom: 1 };

const inRange = (value: unknown, max: number): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= max;

/** Which fields cannot be saved as typed. An emptied number field holds null or undefined. */
export const wrongWorkFields = (typed: Record<AiWorkField, unknown>): AiWorkField[] =>
	AI_WORK_LIMITS.filter(({ field, max }) => !inRange(typed[field], max)).map(({ field }) => field);

/** Both numbers as they hold. `damaged`: what was saved makes no sense, so 1 and 1 hold. */
export function readWorkLimits(value: unknown): { limits: AiWorkLimits; damaged: boolean } {
	const found = value as Record<AiWorkField, number> | null;
	if (!found || typeof found !== 'object' || wrongWorkFields(found).length) return { limits: STRICT_WORK_LIMITS, damaged: true };
	return { limits: { forumWaitAfter: found.forumWaitAfter, writesPerMinutePerRoom: found.writesPerMinutePerRoom }, damaged: false };
}
