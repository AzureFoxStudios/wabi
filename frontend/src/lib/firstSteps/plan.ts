/**
 * What is being built once "Build my server" was pressed, and how far it got. It stays on this device until
 * everything stands, so that a closed browser loses nothing: the owner signs in and it goes on
 * (OwnerReminder.svelte). The password is not in it, as it is not in the answers.
 */
import type { Blueprint } from '../communityBlueprint';
import { readAnswers, roomCount, type Answers, type Room, type Shelf } from './answers';
import { rulesToText } from '../houseRules/ruleText';

/** In the order they are made. The door comes right after the account: until then a new server lets everybody in. */
export const WORKS = ['account', 'door', 'rooms', 'picture', 'rules'] as const;
export type Work = (typeof WORKS)[number];
export interface Plan {
	answers: Answers;
	done: Work[];
	/** What the server called the plan for the rooms. Sent a second time, it says "done" and makes none twice. */
	digest?: string;
}

/** What this plan asks for. The rest was left out by whoever answered. */
export function worksOf(answers: Answers): Work[] {
	const wanted: Record<Work, boolean> = {
		account: true, door: true, rooms: roomsOf(answers).length > 0, picture: answers.picture !== '', rules: rulesToText(answers.rules) !== ''
	};
	return WORKS.filter((work) => wanted[work]);
}
export const workLeft = (plan: Plan): Work[] => worksOf(plan.answers).filter((work) => !plan.done.includes(work));
export const roomsOf = (answers: Answers): Room[] => answers.rooms[answers.purpose] ?? [];

/** A folder that is closed gets a role nobody can take, and its rooms are as closed as the folder. */
export function blueprintOf(answers: Answers): Blueprint {
	const roles = new Map<string, string>();
	let folder: string | undefined;
	const rooms = roomsOf(answers).map((room, at): Blueprint['rooms'][number] => {
		const key = `room-${at + 1}`, name = room.name.trim();
		if (room.kind === 'folder') folder = key;
		if (room.inside && folder && room.kind !== 'folder') return { key, kind: room.kind, name, parent: folder };
		if (!room.closedFor) return { key, kind: room.kind, name, access: { who: 'everyone' } };
		const role = roles.get(room.closedFor) ?? `role-${roles.size + 1}`;
		roles.set(room.closedFor, role);
		return { key, kind: room.kind, name, access: { who: 'role', role } };
	});
	return { version: 1, name: answers.place.trim(), roles: [...roles].map(([name, key]) => ({ key, name, selfAssignable: false, hidden: true })), rooms };
}

/** What the server keeps about who gets in, for each of the three doors. */
export function doorPolicy({ door, guests }: Pick<Answers, 'door' | 'guests'>) {
	return { mode: door === 'invite' ? 'invite' : 'open', allowRegister: door !== 'closed', allowGuest: door === 'open' && guests, emailVerifyRequired: false };
}
export const windowsLit = (answers: Answers): number => roomCount(roomsOf(answers));

const keyOf = (server: string) => `wabi.firstSteps.plan:${server}`;
export function keepPlan(shelf: Shelf, server: string, plan: Plan): void {
	const { step: _step, ...answers } = plan.answers;
	try { shelf.setItem(keyOf(server), JSON.stringify({ ...plan, answers })); } catch { /* then it can only go on in this page */ }
}
export function forgetPlan(shelf: Shelf, server: string): void {
	try { shelf.removeItem(keyOf(server)); } catch { /* nothing there */ }
}
export function keptPlan(shelf: Shelf, server: string): Plan | null {
	try {
		const kept = JSON.parse(shelf.getItem(keyOf(server)) ?? 'null') as Partial<Plan> | null, answers = readAnswers(kept?.answers);
		if (!kept || !answers) return null;
		return { answers, done: WORKS.filter((work) => Array.isArray(kept.done) && kept.done.includes(work)), ...(typeof kept.digest === 'string' ? { digest: kept.digest } : {}) };
	} catch { return null; }
}
