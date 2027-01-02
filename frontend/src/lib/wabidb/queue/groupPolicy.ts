/** Membership is an online, versioned command, never a replay of old UI intent. */
export const GROUP_QUEUE_ACTIONS = new Set([
  'create-group', 'leave-group', 'kick-group-member', 'add-group-member', 'update-group-avatar'
]);
export const GROUP_QUEUE_ERROR = 'Not sent: this old group action has no current membership confirmation. Open the group and review it before making a new change.';
export const CALL_QUEUE_ACTIONS = new Set([
  'voice-channel-join', 'voice-channel-subscribe', 'voice-channel-leave',
  'voice-channel-unsubscribe', 'set-voice-transmit-mode'
]);
export const CALL_QUEUE_ERROR = 'Not sent: this old voice action was replaced by current call intent. Join or leave the channel directly.';
export const ADMIN_ROLE_QUEUE_ACTIONS = new Set(['assign-role', 'remove-role']);
export const ADMIN_ROLE_QUEUE_ERROR = 'Not sent: role changes require an online administrator and server confirmation. Review the member’s current role before making a new change.';
export const BAN_QUEUE_ERROR = 'Not sent: server-wide bans are not available. This request did not revoke account access.';
export const CHANNEL_CLEAR_QUEUE_ERROR = 'Not sent: clearing channel history requires a live server confirmation. Review the channel and request it again while connected.';
export const MESSAGE_QUEUE_ACTIONS = new Set(['send-message', 'message']);
export const MESSAGE_QUEUE_OWNERSHIP_ERROR = 'Not sent automatically: this message has no verified account and server ownership. Existing queued copies are kept for review.';
export const NO_SERVER_QUEUE_ERROR = 'Not sent: nobody can tell any more which server this was for. Please do it again.';

/** What people write: a message, and a correction of one. */
export const isWriting = (type: string): boolean => MESSAGE_QUEUE_ACTIONS.has(type) || type === 'edit-message';
/** What goes out only for the account that did it. */
export const belongsToAnAccount = (type: string): boolean => isWriting(type) || type === 'delete-message';
/** When this device holds too much. Never what people write, and never that they took something away. */
export const mayBeThrownAway = (type: string): boolean => !belongsToAnAccount(type) && type !== 'delete-dm';

/** How a delete is called that stays until the server has answered. One from an earlier Wabi has no such name: it is gone from here once it has left. */
export const KEPT_DELETE = 'delete:';
export const isKeptDelete = ({ type, id }: Pick<QueuedAction, 'type' | 'id'>): boolean => type === 'delete-message' && id.startsWith(KEPT_DELETE);

function isUnownedMessage(action: Pick<QueuedAction, 'type' | 'authority'>): boolean {
  const realm = action.authority?.realm;
  return belongsToAnAccount(action.type) && (typeof realm !== 'string' || !realm.trim());
}

export const queueRejectionReason = (action: Pick<QueuedAction, 'type' | 'authority'>): string =>
  isUnownedMessage(action) ? MESSAGE_QUEUE_OWNERSHIP_ERROR : action.type === 'ban-user' ? BAN_QUEUE_ERROR : action.type === 'clear-channel-messages' ? CHANNEL_CLEAR_QUEUE_ERROR : ADMIN_ROLE_QUEUE_ACTIONS.has(action.type) ? ADMIN_ROLE_QUEUE_ERROR : CALL_QUEUE_ACTIONS.has(action.type) ? CALL_QUEUE_ERROR : GROUP_QUEUE_ERROR;

/** The same as a code, for whoever reads it later (limitRefusal.ts). Undefined where only the sentence above exists. */
export function queueRejectionCode(action: QueuedAction, membership: GroupMembership): string | undefined {
  if (!isWriting(action.type)) return undefined;
  if (isUnownedMessage(action)) return 'no_account';
  const id = (action.payload as { channelId?: unknown } | null)?.channelId;
  return typeof id === 'string' && membership.revision(id) !== null ? 'group_changed' : 'left_group';
}

export function groupQueueDecision(action: QueuedAction, membership: GroupMembership): 'send' | 'defer' | 'reject' {
  if (action.type === 'ban-user' || action.type === 'clear-channel-messages' || GROUP_QUEUE_ACTIONS.has(action.type) || CALL_QUEUE_ACTIONS.has(action.type) || ADMIN_ROLE_QUEUE_ACTIONS.has(action.type)) return 'reject';
  // A public/DM channel is not an account boundary. Never adopt an old or guest
  // draft for the current login just because its channel is not a tracked group.
  if (isUnownedMessage(action)) return 'reject';
  const realm = membership.realm();
  if (action.authority && action.authority.realm !== realm) return 'defer';
  const id = (action.payload as { channelId?: unknown } | null)?.channelId;
  const group = typeof id === 'string' && (membership.tracks(id) || action.authority?.membershipRevision !== undefined);
  if (!group) return 'send';
  if (!action.authority?.membershipRevision) return 'reject';
  if (!membership.ready()) return 'defer';
  // Taking a message away shows nobody anything, whoever came or went since.
  if (action.type === 'delete-message') return membership.revision(id as string) !== null ? 'send' : 'reject';
  return membership.revision(id) === action.authority.membershipRevision ? 'send' : 'reject';
}
import type { QueuedAction } from '../types';
import type { GroupMembership } from '$lib/groupMembership';
