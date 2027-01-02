import type { Socket } from 'socket.io-client';
import { getSocket } from './socketConnection';
import { groupMembership } from './groupAccess';
import { requestGroupOperation, uncertain, GroupOperationError, type GroupOperation, type GroupOperationResult } from './groupOperation';

type Pending = { socket: Socket; controller: AbortController; promise: Promise<GroupOperationResult> };
const pending = new Map<string, Pending>();
// Tries that got no answer, with their request IDs. An explicit retry of a creation
// takes its ID again; never duplicate a group merely because its successful server
// response was lost. No auto replay.
const unanswered = new Map<string, string>();

/** The server has said which groups there are and who is in them, so a try without an answer leaves nothing open any more.
 * Only a creation keeps its request ID: a list does not tell which group came from it. */
export function groupsAreKnown(): void {
  for (const key of unanswered.keys()) if (!pending.has(key) && JSON.parse(key)[1] !== 'create') unanswered.delete(key);
}

export function cancelGroupOperations(socket: Socket): void {
  for (const entry of pending.values()) if (entry.socket === socket) entry.controller.abort();
}

export function performGroupOperation(operation: GroupOperation, data: Record<string, unknown>): Promise<GroupOperationResult> {
  const socket = getSocket();
  const realm = groupMembership.realm();
  const key = JSON.stringify([realm, operation, data]);
  if (!socket?.connected || !realm || !groupMembership.ready()) {
    // This one is not sent. An earlier one was, and nobody knows yet what became of it.
    return Promise.reject(unanswered.has(key) ? uncertain() : new GroupOperationError('OFFLINE', 'Reconnect and wait for your groups to load before making changes'));
  }
  const channelId = typeof data.channelId === 'string' ? data.channelId : '';
  const expectedRevision = operation === 'create' ? undefined : groupMembership.revision(channelId);
  if (operation !== 'create' && expectedRevision === null) {
    return Promise.reject(new GroupOperationError('UNAVAILABLE', 'You no longer have access to this group'));
  }
  const existing = pending.get(key);
  if (existing?.socket === socket) return existing.promise;
  const requestId = (operation === 'create' && unanswered.get(key)) || crypto.randomUUID();
  if (unanswered.size >= 64 && !unanswered.has(key)) unanswered.delete(unanswered.keys().next().value!);
  unanswered.set(key, requestId);
  const controller = new AbortController();
  const entry: Pending = { socket, controller, promise: undefined! };
  entry.promise = requestGroupOperation(socket, operation, { ...data, expectedRevision, requestId },
    () => getSocket() === socket && groupMembership.realm() === realm, controller.signal)
    .then(result => { unanswered.delete(key); return result; })
    .catch(error => {
      if (!(error instanceof GroupOperationError) || error.code !== 'OUTCOME_UNKNOWN') unanswered.delete(key);
      throw error;
    }).finally(() => { if (pending.get(key) === entry) pending.delete(key); });
  pending.set(key, entry);
  return entry.promise;
}
