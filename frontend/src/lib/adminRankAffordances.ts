/**
 * Admin controls the server refuses by rank, mirrored so the panels do not offer them. The
 * server stays the authority (api/admin.rs revoke_upload, api/service_access.rs admin_save).
 */
import { looksLikePrivateConversationId } from './e2eeChannelPolicy';
import { voiceModeratorOutranks } from './voiceModerationRank';

type UploadRef = { uploaderId: number | null; channelId: string | null };

/**
 * The owner revokes any upload. Another admin needs a recorded uploader it is, or strictly
 * outranks, and not another account's file in a DM or group.
 */
export function canOfferUploadRevoke(
	actor: { dbUserId?: number | null; highestRole?: string | null } | null | undefined,
	file: UploadRef,
	uploaderRole: string | null | undefined,
): boolean {
	if ((actor?.highestRole ?? '').toLowerCase() === 'owner') return true;
	if (file.uploaderId == null || !actor?.dbUserId) return false;
	if (file.uploaderId === actor.dbUserId) return true;
	if (!voiceModeratorOutranks(actor.highestRole, uploaderRole)) return false;
	return !(file.channelId && looksLikePrivateConversationId(file.channelId));
}

/** Only the owner changes what the built-in owner and admin roles reach. */
export function serviceRoleServicesLocked(roleId: string, actorRole: string | null | undefined): boolean {
	return (actorRole ?? '').toLowerCase() !== 'owner' && (roleId === 'builtin:owner' || roleId === 'builtin:admin');
}

const STAFF_ROLES = new Set(['owner', 'admin', 'mod', 'moderator']);

/** The roles to offer for an account: a bot is never staff (socketio/wiring_handlers.rs, assign-role). */
export function rolesOfferedTo<Role extends string>(target: { isBot?: boolean } | null | undefined, roles: readonly Role[]): Role[] {
	return target?.isBot === true ? roles.filter((role) => !STAFF_ROLES.has(role.toLowerCase())) : [...roles];
}

type RemovalAnswer = { status: number; body: unknown };

/**
 * Sends a file removal; when the server answers that the file is in a private chat the owner
 * is not in (409 confirm_private_chat_removal, api/admin.rs and api/server_center.rs), asks by
 * the chat's name and resends exactly once with that chat's id. Anything else is returned.
 */
export async function removeWithPrivateChatConfirm(
	send: (confirmId?: string) => Promise<RemovalAnswer>,
	ask: (name: string) => Promise<boolean>,
): Promise<'done' | 'declined' | RemovalAnswer> {
	let answer = await send();
	const body = answer.body as { code?: unknown; conversationId?: unknown; conversationName?: unknown } | null;
	if (
		answer.status === 409 &&
		body?.code === 'confirm_private_chat_removal' &&
		typeof body.conversationId === 'string' &&
		typeof body.conversationName === 'string'
	) {
		if (!(await ask(body.conversationName))) return 'declined';
		answer = await send(body.conversationId);
	}
	return answer.status >= 200 && answer.status < 300 ? 'done' : answer;
}
