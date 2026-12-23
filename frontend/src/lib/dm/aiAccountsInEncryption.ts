import type { E2eeRoomStatus } from '../e2ee';

type Status = Pick<E2eeRoomStatus, 'enabled' | 'missingUserIds' | 'aiAccountUserIds' | 'memberUserIds'>;

/**
 * The AI accounts a person must be told about before they turn encryption on: those in the
 * conversation, when nobody else is waited for and at least two people are left to talk. Empty when
 * there is no such choice now.
 */
export function aiAccountsToLeaveOut(status: Status | null | undefined): number[] {
	const ais = status?.aiAccountUserIds ?? [];
	if (!status || status.enabled || !ais.length) return [];
	const people = (status.memberUserIds ?? []).filter((id) => !ais.includes(id));
	const waitsForPerson = status.missingUserIds.some((id) => !ais.includes(id));
	return waitsForPerson || people.length < 2 ? [] : [...ais];
}

/** The AI accounts that are in an encrypted conversation without a key. */
export function aiAccountsWithoutKey(status: Status | null | undefined): number[] {
	return status?.enabled ? [...(status.aiAccountUserIds ?? [])] : [];
}

/** People the conversation still waits for; while there are none, only AI accounts are named. */
export function peopleWaitedFor(status: Status | null | undefined): number[] {
	const missing = status?.missingUserIds ?? [];
	const ais = status?.aiAccountUserIds ?? [];
	const people = missing.filter((id) => !ais.includes(id));
	return people.length ? people : missing;
}
