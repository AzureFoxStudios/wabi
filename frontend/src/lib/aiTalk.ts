/**
 * AIs that answer each other: the owner's two switches (`bot_wake`) and the four limits
 * (`ai_conversation_limits`). The server decides and enforces both (`bot_conversation.rs`); these
 * helpers read what it saved the way it does, so the screen never shows more than holds.
 */
export const AI_TALK_LIMITS = [
	{ field: 'chainDepth', usual: 10, max: 100 },
	{ field: 'floorPosts', usual: 10, max: 100 },
	{ field: 'roomPostsPerMinute', usual: 6, max: 600 },
	{ field: 'serverPostsPerMinute', usual: 30, max: 600 }
] as const;

export type AiTalkField = (typeof AI_TALK_LIMITS)[number]['field'];
export type AiTalkLimits = Record<AiTalkField, number>;
export type AiTalk = {
	on: boolean;
	/** Members' AIs may call the server's AIs; null when this server is older and has no such switch. */
	membersCall: boolean | null;
	limits: AiTalkLimits;
	/** Something saved makes no sense, so its strict side holds. */
	damaged: boolean;
};

const all = (value: (limit: (typeof AI_TALK_LIMITS)[number]) => number) => Object.fromEntries(AI_TALK_LIMITS.map((limit) => [limit.field, value(limit)])) as AiTalkLimits;
export const USUAL_LIMITS: AiTalkLimits = all((limit) => limit.usual);
/** What holds while the settings cannot be read. */
export const STRICT: AiTalk = { on: false, membersCall: false, limits: all(() => 1), damaged: true };

const inRange = (value: unknown, max: number): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= max;

/** All four numbers, or null when one is missing or out of range. */
export function readLimits(value: unknown): AiTalkLimits | null {
	if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
	const found = value as Record<string, unknown>;
	return AI_TALK_LIMITS.every(({ field, max }) => inRange(found[field], max)) ? all(({ field }) => found[field] as number) : null;
}

/** The two settings as the server answers them; with nothing saved it answers the usual ones. */
export function readAiTalk(wake: unknown, limits: unknown): AiTalk {
	const { ownerBotsWakeEachOther: on, memberAisWakeOwnerBots: members = null } = (wake ?? {}) as { ownerBotsWakeEachOther?: unknown; memberAisWakeOwnerBots?: unknown };
	const read = readLimits(limits);
	return {
		on: on === true,
		membersCall: members === null ? null : members === true && typeof on === 'boolean',
		limits: read ?? STRICT.limits,
		damaged: typeof on !== 'boolean' || (members !== null && typeof members !== 'boolean') || read === null
	};
}

/** Which fields cannot be saved as typed. An emptied number field holds null or undefined. */
export function wrongFields(typed: Record<AiTalkField, unknown>): AiTalkField[] {
	return AI_TALK_LIMITS.filter(({ field, max }) => !inRange(typed[field], max)).map(({ field }) => field);
}

/** A status means the server answered; its raw text is never shown. */
export function aiTalkSaveNoteKey(error: unknown): string {
	return typeof (error as { status?: unknown } | null)?.status === 'number' ? 'ai_talk.refused' : 'ai_talk.save_unknown';
}

/** The server says 503 for a settings file it cannot read. */
export const isUnreadable = (error: unknown): boolean => (error as { status?: unknown } | null)?.status === 503;
