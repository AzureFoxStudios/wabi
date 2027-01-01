/** Application receipts, not Socket.IO emit completion. No UI/store imports. */
export const UNCONFIRMED_MESSAGE = 'Delivery not confirmed. This message may have been sent; check the conversation before sending again.';
/** With a server that knows a repeated message, the line may take this long before anybody hears of doubt. */
export const PATIENT_RECEIPT_MS = 120_000;
const RESEND_FOR_MS = 24 * 60 * 60 * 1000;
/** A live room stores nothing. The server remembers for a quarter of an hour what was posted there. */
const RESEND_FOR_IN_LIVE_ROOM_MS = 10 * 60 * 1000;
/**
 * For each connection, what the server said in `init` if it recognises a message it already has: a
 * value of its own for as long as it runs. False for an older server.
 */
const knowsRepeats = new WeakMap<object, string | false>();
export const noteKnowsRepeats = (socket: object, said: unknown): void => { knowsRepeats.set(socket, typeof said === 'string' && said ? said : false); };
/** Nothing before `init`: then nobody knows yet. */
export const serverKnowsRepeats = (socket: object): string | false | undefined => knowsRepeats.get(socket);
/**
 * A message may be sent a second time by itself: the server it went to (`sentTo`) and this one both
 * post it once, and it isn't too long ago. What a live room had is forgotten when the server restarts.
 * `kept`, `keeps`: the room kept what is written there when the message was sent, and it does now
 * (retentionDisplay.ts). Said where nothing is kept, a message never goes again into a room that keeps it.
 */
export const mayGoAgain = (socket: object, sent: { attemptedAt?: number; sentTo?: string; kept?: boolean }, keeps: boolean, now = Date.now()): boolean => {
  const server = knowsRepeats.get(socket);
  if (!server || !sent.sentTo || sent.attemptedAt === undefined || (keeps ? !sent.kept : sent.sentTo !== server)) return false;
  return now - sent.attemptedAt < (keeps ? RESEND_FOR_MS : RESEND_FOR_IN_LIVE_ROOM_MS);
};

export type MessageReceiptKey = { channelId: string; clientMessageId: string };
export type MessageAcceptance = MessageReceiptKey & { messageId: string; timestamp: number };
export type MessageFailure = MessageReceiptKey & { outcome: 'rejected' | 'unknown'; error: string; reason?: string };
/** `as`: what the message is called on the server, where its answer said so. */
export type MessageSettlement = { status: 'synced'; as?: { messageId: string; timestamp: number } } | { status: 'failed'; error: string; outcome: 'rejected' | 'unknown'; reason?: string };

type CorrelatedMessage = { id?: string; userId?: string; senderStableId?: string; clientMessageId?: string };
function sender(message: CorrelatedMessage): string | null {
  if (message.userId && message.senderStableId && message.userId !== message.senderStableId) return null;
  return message.senderStableId || message.userId || null;
}
export function isOwnMessage(message: CorrelatedMessage, user: { id: string; dbUserId?: number | null } | null): boolean {
  if (!user) return false;
  const id = Number.isSafeInteger(user.dbUserId) && (user.dbUserId as number) > 0 ? `user-${user.dbUserId}` : user.id;
  return !!id && sender(message) === id;
}
const hasServerId = (message: CorrelatedMessage): boolean => !!message.id && !message.id.startsWith('optimistic:');
/** Client nonces are sender-scoped; peers cannot claim another sender's intent. What the server gave two ids is two messages. */
export function isSameMessageIdentity(candidate: CorrelatedMessage, incoming: CorrelatedMessage): boolean {
  if (candidate.id !== incoming.id && hasServerId(candidate) && hasServerId(incoming)) return false;
  if (candidate.clientMessageId && candidate.clientMessageId === incoming.clientMessageId) {
    return !!sender(candidate) && sender(candidate) === sender(incoming);
  }
  if (candidate.id && candidate.id === incoming.id) {
    return !(candidate.clientMessageId && incoming.clientMessageId && candidate.clientMessageId !== incoming.clientMessageId);
  }
  return false;
}

function receiptKey(value: any): value is MessageReceiptKey {
  return typeof value?.channelId === 'string' && !!value.channelId.trim() &&
    typeof value.clientMessageId === 'string' && !!value.clientMessageId.trim();
}

export function parseMessageAcceptance(value: unknown): MessageAcceptance | null {
  const payload = value as MessageAcceptance;
  if (!receiptKey(payload) || typeof payload.messageId !== 'string' || !payload.messageId.trim() ||
    payload.messageId.startsWith('optimistic:') || !Number.isFinite(payload.timestamp) || payload.timestamp < 0) return null;
  return { channelId: payload.channelId, clientMessageId: payload.clientMessageId,
    messageId: payload.messageId, timestamp: payload.timestamp };
}

export function parseMessageFailure(value: unknown): MessageFailure | null {
  const payload = value as MessageFailure;
  if (!receiptKey(payload)) return null;
  const rejected = payload.outcome === 'rejected';
  const code = (value as { code?: unknown }).code;
  // An old server's unclassified failure does not prove the write never happened.
  return { channelId: payload.channelId, clientMessageId: payload.clientMessageId,
    outcome: rejected ? 'rejected' : 'unknown',
    reason: rejected && typeof code === 'string' && code ? code.slice(0, 80) : rejected ? 'refused' : 'unconfirmed',
    error: rejected && typeof payload.error === 'string' && payload.error.trim()
      ? `Not sent: ${payload.error.slice(0,500)}` : UNCONFIRMED_MESSAGE };
}

/** One bounded deadline per submitted intent, shared by online and queued sends. */
export class MessageDeliveryTracker {
  private sockets = new WeakMap<object, Map<string, { finish: (unknown: boolean) => void }>>();
  constructor(
    private timeoutMs = 15_000,
    private schedule = setTimeout.bind(globalThis),
    private cancelTimer = clearTimeout.bind(globalThis)
  ) {}
  private key(key: MessageReceiptKey): string { return JSON.stringify([key.channelId, key.clientMessageId]); }
  has(socket: object, key: MessageReceiptKey): boolean { return this.sockets.get(socket)?.has(this.key(key)) ?? false; }
  start(socket: object, key: MessageReceiptKey, onUnknown: () => void, dispose: () => void = () => {}, timeoutMs = this.timeoutMs): () => void {
    let entries = this.sockets.get(socket);
    if (!entries) { entries = new Map(); this.sockets.set(socket, entries); }
    const id = this.key(key);
    if (entries.has(id)) throw new Error('This message already has a pending delivery attempt');
    let done = false;
    const finish = (unknown: boolean) => {
      if (done) return;
      done = true;
      this.cancelTimer(timer);
      entries!.delete(id);
      dispose();
      if (unknown) onUnknown();
    };
    const timer = this.schedule(() => finish(true), timeoutMs);
    // Unit fixtures/browser commands must not keep a process alive on their own.
    timer?.unref?.();
    entries.set(id, { finish });
    return () => finish(false);
  }
  settle(socket: object, key: MessageReceiptKey): void { this.sockets.get(socket)?.get(this.key(key))?.finish(false); }
  /** Whoever signs out takes nothing along: what was on its way is not sent at the next sign-in. */
  forget(socket: object): void { for (const pending of [...(this.sockets.get(socket)?.values() ?? [])]) pending.finish(false); }
  unconfirm(socket: object, key?: MessageReceiptKey): void {
    const entries = this.sockets.get(socket);
    if (key) entries?.get(this.key(key))?.finish(true);
    else for (const pending of [...(entries?.values() ?? [])]) pending.finish(true);
  }
}

export const messageDeliveries = new MessageDeliveryTracker();
