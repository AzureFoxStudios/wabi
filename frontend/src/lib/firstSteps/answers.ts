/**
 * What somebody answers while they set up a new server (FirstSteps.svelte), and how it waits in this tab.
 * Nothing in here talks to a server. The password is not part of the answers, so it can't be stored with them.
 */
import type { RoomKind } from '../communityBlueprint';
import { MOST_RULE_TEXT, rulesToText, type Rule } from '../houseRules/ruleText';

export type StepId = 'hello' | 'name' | 'password' | 'place' | 'purpose' | 'rooms' | 'door' | 'keep' | 'rules' | 'check';
export type PartId = 'you' | 'place' | 'house' | 'build';
export const STEPS: readonly { id: StepId; part: PartId | null }[] = [
	{ id: 'hello', part: null },
	{ id: 'name', part: 'you' }, { id: 'password', part: 'you' },
	{ id: 'place', part: 'place' }, { id: 'purpose', part: 'place' }, { id: 'rooms', part: 'place' },
	{ id: 'door', part: 'house' }, { id: 'keep', part: 'house' }, { id: 'rules', part: 'house' },
	{ id: 'check', part: 'build' }
];
export const PARTS: readonly PartId[] = ['you', 'place', 'house', 'build'];
export const stepAt = (id: StepId): number => STEPS.findIndex((step) => step.id === id);

/** `inside`: it stands in the folder above it. `closedFor`: a folder that only people with this role open. */
export interface Room { id: number; kind: RoomKind; name: string; inside: boolean; closedFor?: string }
export type Door = 'invite' | 'open' | 'closed';
export const DOORS: readonly Door[] = ['invite', 'open', 'closed'];
export const KEEPS = ['live', '1h', '24h', '7d', '30d', 'forever'] as const;
export type Keep = (typeof KEEPS)[number];
export const PURPOSES = ['friends', 'project', 'community', 'school', 'business', 'empty'] as const;
export type Purpose = (typeof PURPOSES)[number];
/** As many rooms and folders as this page takes. A server takes 500 in one go; whoever needs those has a plan for it in Settings. */
export const MOST_ROOMS = 60;

export interface Answers {
	step: StepId;
	name: string;
	handle: string;
	/** They typed the @name themselves, so it no longer follows the name. */
	ownHandle: boolean;
	place: string;
	/** A small picture as a data: address, or nothing. */
	picture: string;
	purpose: Purpose;
	/** The rooms of every purpose somebody looked at: picking another one and coming back loses nothing. */
	rooms: Partial<Record<Purpose, Room[]>>;
	door: Door;
	guests: boolean;
	keep: Keep;
	rules: Rule[];
	/** A text of their own that isn't cut into rules yet. */
	pasted: string;
	/** Lines of a pasted text that didn't look like rules, until somebody says what becomes of each. */
	left: string[];
	/** Nobody posts before they said yes to the rules. */
	sayYes: boolean;
}

export const noAnswers = (): Answers => ({
	step: 'hello', name: '', handle: '', ownHandle: false, place: '', picture: '', purpose: 'friends', rooms: {},
	door: 'invite', guests: false, keep: '30d', rules: [], pasted: '', left: [], sayYes: false
});

let lastId = 0;
export const newId = (): number => ++lastId;
export const newRoom = (kind: RoomKind, name = '', inside = false, closedFor?: string): Room =>
	({ id: newId(), kind, name, inside, ...(closedFor ? { closedFor } : {}) });

/** A word of the language files that names a room, and `>` in front of one that stands in the folder above. */
const STARTS: Record<Purpose, readonly [RoomKind, string, ('inside' | 'closed')?][]> = {
	friends: [['text', 'general'], ['gallery', 'pictures'], ['folder', 'talk'], ['voice', 'couch', 'inside'], ['voice', 'games', 'inside']],
	project: [['announcement', 'news'], ['text', 'general'], ['planning', 'board'], ['wiki', 'handbook'], ['folder', 'talk'], ['voice', 'meeting', 'inside']],
	community: [['announcement', 'announcements'], ['text', 'hello'], ['text', 'general'], ['forum', 'questions'], ['gallery', 'gallery'], ['folder', 'talk'], ['voice', 'lounge', 'inside']],
	school: [['announcement', 'news'], ['text', 'general'], ['forum', 'homework'], ['wiki', 'notes'], ['folder', 'teachers', 'closed'], ['text', 'staff', 'inside']],
	business: [['announcement', 'news'], ['text', 'everyone'], ['planning', 'plans'], ['wiki', 'how'], ['folder', 'managers', 'closed'], ['text', 'office', 'inside']],
	empty: [['text', 'general']]
};
/** The rooms a purpose begins with, in the language in use. */
export function startRooms(purpose: Purpose, word: (name: string) => string): Room[] {
	return STARTS[purpose].map(([kind, name, how]) => newRoom(kind, word(name), how === 'inside', how === 'closed' ? word(name) : undefined));
}

/** The @name a name gives. Nothing when it has no Latin letter to begin with: then they type one. */
export function handleOf(name: string): string {
	const plain = name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9_]+/g, '').replace(/^[^a-z]+/, '');
	return plain.slice(0, 32);
}
export const handleFits = (handle: string): boolean => /^[a-z][a-z0-9_]{1,31}$/.test(handle);
export const PASSWORD_LEAST = 8;
/** The server takes 72 bytes. A Thai letter has three of them, so this can't be said as a number of letters. */
export const passwordTooLong = (password: string): boolean => new TextEncoder().encode(password).length > 72;
/** What can't be seen and would turn a line around or make one name look like another. The server refuses it. */
const HIDDEN = /[\p{Cc}\u202A-\u202E\u2066-\u2069]/u;
/** A person's name takes even less. What holds an emoji together (U+200D, U+FE0F) stays. */
const HIDDEN_IN_NAME = /[\p{Cc}\u00AD\u034F\u061C\u115F\u1160\u200B\u200C\u200E\u200F\u2028-\u202E\u2060-\u206F\u3164\uFEFF\uFFA0\uFFF0-\uFFFB]/u;

export const roomCount = (rooms: readonly Room[]): number => rooms.filter((room) => room.kind !== 'folder').length;
/** The first room that can't be made like this, and why. */
export function roomProblem(rooms: readonly Room[]): { id: number; why: 'empty' | 'twice' | 'hidden' } | null {
	const seen = new Set<string>();
	let folder = 0;
	for (const room of rooms) {
		if (room.kind === 'folder') folder = room.id;
		const name = room.name.trim();
		if (!name) return { id: room.id, why: 'empty' };
		if (HIDDEN.test(name)) return { id: room.id, why: 'hidden' };
		const key = `${room.inside ? folder : 0} ${room.kind} ${name.toLowerCase()}`;
		if (seen.has(key)) return { id: room.id, why: 'twice' };
		seen.add(key);
	}
	return null;
}

/** What is missing on a page, as the end of a text key. Nothing: on to the next one. */
export function missing(step: StepId, answers: Answers, rooms: readonly Room[], password: string, again: string): string | null {
	if (step === 'name') return answers.name.trim().length < 2 ? 'name' : HIDDEN_IN_NAME.test(answers.name.trim()) ? 'name_hidden' : /^[@＠﹫]/.test(answers.name.trim()) ? 'name_at' : handleFits(answers.handle) ? null : 'handle';
	if (step === 'password') return [...password].length < PASSWORD_LEAST ? 'password' : passwordTooLong(password) ? 'password_most' : password === again ? null : 'again';
	if (step === 'place') return !answers.place.trim() ? 'place' : HIDDEN.test(answers.place.trim()) ? 'place_hidden' : null;
	if (step === 'rooms') { if (!roomCount(rooms)) return 'rooms_none'; const problem = roomProblem(rooms); return problem && `room_${problem.why}`; }
	if (step === 'rules') return answers.left.length ? 'rules_left' : [...rulesToText(answers.rules)].length > MOST_RULE_TEXT ? 'rules_long' : null;
	return null;
}

// ─── What waits in the tab ─────────────────────────────────────────────────
export type Shelf = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
const keyOf = (server: string) => `wabi.firstSteps:${server}`;

export function keepAnswers(shelf: Shelf, server: string, answers: Answers): void {
	try { shelf.setItem(keyOf(server), JSON.stringify(answers)); } catch { /* no room or not allowed: a reload then starts over */ }
}
export function forgetAnswers(shelf: Shelf, server: string): void {
	try { shelf.removeItem(keyOf(server)); } catch { /* nothing there */ }
}
export function keptAnswers(shelf: Shelf, server: string): Answers | null {
	try { return readAnswers(JSON.parse(shelf.getItem(keyOf(server)) ?? 'null')); } catch { return null; }
}
/** What was kept, as far as it still makes sense. Every field is looked at: an older Wabi may have written it. */
export function readAnswers(kept: unknown): Answers | null {
	if (!kept || typeof kept !== 'object') return null;
	const found = kept as Partial<Record<keyof Answers, unknown>>;
	const empty = noAnswers();
	const text = (value: unknown, most: number) => (typeof value === 'string' ? value.slice(0, most) : '');
	const one = <T extends string>(value: unknown, of: readonly T[], otherwise: T) => (of.includes(value as T) ? value as T : otherwise);
	const list = (value: unknown) => (Array.isArray(value) ? value.filter((entry) => entry && typeof entry === 'object') : []) as Record<string, unknown>[];
	const rooms: Answers['rooms'] = {};
	for (const purpose of PURPOSES) {
		const kept = (found.rooms as Record<string, unknown> | undefined)?.[purpose];
		if (Array.isArray(kept)) rooms[purpose] = list(kept).slice(0, MOST_ROOMS).map((room) =>
			newRoom(one(room.kind, ROOM_KINDS, 'text'), text(room.name, 40), room.inside === true, text(room.closedFor, 40) || undefined));
	}
	return {
		step: one(found.step, STEPS.map((step) => step.id), empty.step),
		name: text(found.name, 32), handle: text(found.handle, 32), ownHandle: found.ownHandle === true,
		place: text(found.place, 80), picture: /^data:image\/(?:png|webp|jpeg);base64,/.test(text(found.picture, 40)) ? String(found.picture) : '',
		purpose: one(found.purpose, PURPOSES, empty.purpose), rooms,
		door: one(found.door, DOORS, empty.door), guests: found.guests === true, keep: one(found.keep, KEEPS, empty.keep),
		rules: list(found.rules).map((rule) => ({ id: newId(), name: text(rule.name, MOST_RULE_TEXT), more: text(rule.more, MOST_RULE_TEXT) })),
		pasted: text(found.pasted, 20_000), left: Array.isArray(found.left) ? found.left.filter((line) => typeof line === 'string').slice(0, 500) : [], sayYes: found.sayYes === true
	};
}
const ROOM_KINDS: readonly RoomKind[] = ['folder', 'text', 'voice', 'announcement', 'forum', 'wiki', 'gallery', 'planning'];
