import { ensureFreshAccessToken } from './authRefresh';
import { getApiBaseFor } from './utils';
import { getAuthToken } from '../authSession';
import type { Access, Blueprint, RoomKind } from '../communityBlueprint';

export interface SetupRemark { code: string; path: string; message: string; names?: string[] }
export interface PlannedRole { key: string; name: string; description: string; selfAssignable: boolean; hidden: boolean; opens: number }
export interface PlannedRoom {
	key: string; kind: RoomKind; name: string; description: string; parent: string | null; depth: number;
	access: Access; roleName: string | null; inherited: boolean; openToAll: boolean;
}
export interface SetupRun { id: string; name: string; step: string; startedAt: string; rooms: number; roles: number }
export interface SetupPreview {
	digest: string;
	name: string;
	/** How long the new rooms keep messages: "24h", "forever", … */
	retention: string;
	/** New members are told that staff will give them a role. */
	newMembersWait: boolean;
	counts: { folders: number; rooms: number; roles: number };
	kept: { rooms: number; roles: number };
	roles: PlannedRole[];
	rooms: PlannedRoom[];
	warnings: SetupRemark[];
	running: SetupRun | null;
}
export interface SetupStatus { running: SetupRun | null; working: boolean; closedRooms: number }

/** What the server said no to. `problems` names each place in the blueprint. */
export class SetupError extends Error {
	constructor(message: string, readonly status: number, readonly problems: SetupRemark[] = []) { super(message); }
}

async function call<T>(server: string, path: string, body?: unknown, place = 'community-setup'): Promise<T> {
	await ensureFreshAccessToken(server);
	const token = getAuthToken(server);
	const response = await fetch(`${getApiBaseFor(server)}/api/server-center/${place}${path}`, {
		method: body === undefined ? 'GET' : 'POST',
		headers: { Authorization: `Bearer ${token ?? ''}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
		credentials: 'include',
		body: body === undefined ? undefined : JSON.stringify(body)
	});
	const isJson = /\bjson\b/i.test(response.headers.get('content-type') ?? '');
	const answer = isJson ? await response.json().catch(() => null) : null;
	if (!response.ok || !answer) {
		throw new SetupError(typeof answer?.error === 'string' ? answer.error : '', response.status, Array.isArray(answer?.problems) ? answer.problems : []);
	}
	return answer as T;
}

/** The names of the listed roles this server has. A list that cannot be read is an error, never "none". */
export async function listedRoleNames(server: string): Promise<string[]> {
	const { roles } = await call<{ roles?: { name?: unknown }[] }>(server, '', undefined, 'community-roles');
	if (!Array.isArray(roles)) throw new SetupError('', 200);
	return roles.map((role) => String(role.name ?? ''));
}
export const setupStatus = (server: string) => call<SetupStatus>(server, '');
/** The blueprint goes as it is: the server reads forms, files and AI answers the same way. */
export const previewSetup = (server: string, blueprint: unknown) => call<SetupPreview>(server, '/preview', { blueprint });
export const applySetup = (server: string, blueprint: Blueprint, digest: string) => call<{ finished: { rooms: number; roles: number } }>(server, '/apply', { blueprint, digest });
export const resumeSetup = (server: string) => call<{ finished: { rooms: number; roles: number } }>(server, '/resume', {});
export const abandonSetup = (server: string) => call<{ removed: number; left: number }>(server, '/abandon', {});
