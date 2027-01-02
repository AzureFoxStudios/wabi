import type { Socket } from 'socket.io-client';
import { get } from 'svelte/store';
import { isDeafened, isMuted } from './callingStateStores';
import { _ } from './i18n';
import { VoiceTimeoutError } from './voiceTimeout';
import { isMutedByRoom, keepRoomMute, keptRoomMute, rememberVoiceAdmission, setMutedByRoom } from './voiceAdmissionState';

type AdmissionSocket = Pick<Socket, 'id' | 'connected' | 'on' | 'off' | 'emit'>;
export type VoiceAdmissionReply = {
  channelId?: string;
  requestId?: string;
  error?: string;
  message?: string;
  established?: boolean;
  listeningOnly?: boolean;
  mutedOnEntry?: boolean;
  serverMuted?: boolean;
  serverDeafened?: boolean;
  /** Every other device in the room: [account, connection, whether it can lock]. undefined: an older server, which doesn't say it. */
  with?: unknown;
  [reason: string]: unknown;
};
type Reply = VoiceAdmissionReply;
let nextRequest = 0;

/** Control-plane admission must finish before either media transport starts.
 * Never infer admission from a global roster broadcast or a local emit. */
export async function requestVoiceAdmission(
  socket: AdmissionSocket,
  channelId: string,
  listeningOnly: boolean,
  ensureMembership: (channelId: string) => Promise<unknown>,
  signal?: AbortSignal,
  timeoutMs = 10_000,
  /** True when this device was already in a call: moved, or joining again after a dropped connection. */
  staying = false,
  /** What this device says about its keys. Without it the others take this for an older app, and the room is open. */
  lock?: GroupCard,
): Promise<VoiceAdmissionReply> {
  // The person's own mute and deafen go with the request, so the server never
  // takes them for unmuted in between. A mute the last room caused stays behind,
  // and so does one left over from an earlier call. Read again at each step: a
  // press of the button while the server is being asked must never be undone.
  const keeps = staying || listeningOnly;
  const start = get(isMuted);
  const own = () => {
    const kept = keptRoomMute(); // during a call the button is about the call, not about the room
    return {
      muted: kept ? kept.muted && !kept.byRoom : (keeps || get(isMuted) !== start) && get(isMuted) && !isMutedByRoom(),
      deafened: get(isDeafened)
    };
  };
  let sent = own();
  const reply = await requestAdmission(
    socket,
    channelId,
    listeningOnly ? 'voice-channel-subscribe' : 'voice-channel-join',
    'voice-channel-admitted',
    'voice-channel-error',
    () => ({ ...(sent = own()), lock }),
    ensureMembership,
    signal,
    timeoutMs,
  );
  const admission = rememberVoiceAdmission(channelId, reply);
  // This is only the local initial control state. The Authority remains the
  // security boundary and separately enforces publish/subscribe permissions.
  // A muted-on-entry user may self-unmute; a server-muted/listen-only user may
  // click controls but the transport grant remains fail-closed.
  const now = own();
  if (!listeningOnly) {
    const byRoom = admission.mutedOnEntry || admission.listeningOnly;
    const next = { muted: now.muted || admission.serverMuted || byRoom, byRoom: !now.muted && !admission.serverMuted && byRoom };
    if (keptRoomMute()) keepRoomMute(next);
    else { setMutedByRoom(next.byRoom); isMuted.set(next.muted); }
  }
  if (now.muted !== sent.muted || now.deafened !== sent.deafened) socket.emit('voice-self-state', now);
  return reply;
}

/** What a device says about itself when it wants to come into the call of a group or a voice room (callLock/groupLock.ts): its card, or
 * `false` where it can keep no key. */
export type GroupCard = string | false;
/** The server has let this device in. */
export interface GroupAdmission {
  /** Somebody else is in the call already. */
  readonly established: boolean;
  /** Every other device in it: [account, connection, card]. undefined: an older server, which doesn't say it. */
  readonly with: unknown;
  /** Somebody was in it a moment ago who can't lock it, and may be back. */
  readonly open: boolean;
}
const letIn = (reply: Reply): GroupAdmission => ({ established: reply.established === true, with: reply.with, open: reply.open === true });

export function requestGroupCallAnswer(
  socket: AdmissionSocket, channelId: string, callerId: string, isVideoCall: boolean, lock: GroupCard,
  ensureMembership: (channelId: string) => Promise<unknown>, signal?: AbortSignal,
): Promise<GroupAdmission> {
  return requestAdmission(socket, channelId, 'call-answer', 'group-call-admitted', 'call-error',
    { callerId, isVideoCall, lock }, ensureMembership, signal, 10_000).then(letIn);
}

export function requestGroupCallStart(
  socket: AdmissionSocket, channelId: string, isVideoCall: boolean, lock: GroupCard,
  ensureMembership: (channelId: string) => Promise<unknown>, signal?: AbortSignal,
): Promise<GroupAdmission> {
  return requestAdmission(socket, channelId, 'call-initiate', 'group-call-started', 'call-error',
    { isVideoCall, lock }, ensureMembership, signal, 10_000).then(letIn);
}

/** Resume only the membership incarnation the user actually joined. This is
 * deliberately non-ringing, including after an empty server runtime restart. */
export function requestGroupCallReadmission(
  socket: AdmissionSocket, channelId: string, membershipRevision: string, lock: GroupCard,
  ensureMembership: (channelId: string) => Promise<unknown>, signal?: AbortSignal,
): Promise<GroupAdmission> {
  return requestAdmission(socket, channelId, 'call-initiate', 'group-call-started', 'call-error',
    { rejoin: true, membershipRevision, lock }, ensureMembership, signal, 10_000).then(letIn);
}

async function requestAdmission(
  socket: AdmissionSocket, channelId: string, event: string, successEvent: string, errorEvent: string,
  data: Record<string, unknown> | (() => Record<string, unknown>), ensureMembership: (channelId: string) => Promise<unknown>,
  signal: AbortSignal | undefined, timeoutMs: number,
): Promise<Reply> {
  signal?.throwIfAborted();
  const socketId = socket.id;
  if (!socket.connected) throw new Error('Voice admission requires a connection');
  await ensureMembership(channelId);
  signal?.throwIfAborted();
  if (!socket.connected || socket.id !== socketId) throw new Error('Connection changed during voice admission');
  const requestId = `voice-${++nextRequest}`;
  return new Promise<Reply>((resolve, reject) => {
    let settled = false;
    const matches = (reply: Reply) => reply?.channelId === channelId && reply.requestId === requestId;
    const finish = (error?: Error, reply: Reply = {}) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.off(successEvent, admitted);
      socket.off(errorEvent, denied);
      socket.off('disconnect', disconnected);
      signal?.removeEventListener('abort', aborted);
      if (error) reject(error); else resolve(reply);
    };
    const admitted = (reply: Reply) => {
      if (matches(reply)) finish(socket.connected && socket.id === socketId
        ? undefined : new Error('Connection changed during voice admission'), reply);
    };
    const denied = (reply: Reply) => {
      if (!matches(reply)) return;
      // The server's own words are for an older app. This one can lock a call, just not on this device.
      const text = reply.code === 'call_is_locked' ? get(_)('calls.lock_outside') : reply.error || reply.message || 'Voice admission denied';
      finish(reply.code === 'timed_out'
        ? new VoiceTimeoutError(text, typeof reply.until === 'string' ? reply.until : null)
        : new Error(text));
    };
    const disconnected = () => finish(new Error('Disconnected during voice admission'));
    const aborted = () => finish(new DOMException('Voice admission cancelled', 'AbortError'));
    const timer = setTimeout(() => finish(new Error('Voice admission timed out')), timeoutMs);
    socket.on(successEvent, admitted);
    socket.on(errorEvent, denied);
    socket.on('disconnect', disconnected);
    signal?.addEventListener('abort', aborted, { once: true });
    try { socket.emit(event, { ...(typeof data === 'function' ? data() : data), channelId, requestId }); }
    catch (error) { finish(error instanceof Error ? error : new Error(String(error))); }
  });
}
