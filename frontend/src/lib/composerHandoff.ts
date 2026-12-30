import { tick } from 'svelte';
import { get, writable } from 'svelte/store';
import type { MessageEntity } from './socket-types';

/** What comes back with a message its writer takes back: what it answered, and its marked places. */
export interface ReturnedMessage { replyTo?: string; entities?: MessageEntity[]; }
export interface ComposerHandoff { id: string; channelId: string; text: string; isCurrent: () => boolean; returned?: ReturnedMessage; }
export const composerHandoff = writable<ComposerHandoff | null>(null);

/** A one-shot insertion, not a send operation. Existing text and attachments remain owned by the composer. */
export function stageComposerHandoff(channelId: string, text: string, isCurrent: () => boolean): void {
    if (text.length > 8192) throw new Error('Invalid or oversized chat reference.');
    stage(channelId, text, isCurrent);
}

function stage(channelId: string, text: string, isCurrent: () => boolean, returned?: ReturnedMessage): string {
    if (!isCurrent()) throw new Error('The account or server changed before opening chat.');
    if (!channelId || !text.trim()) throw new Error('Invalid or oversized chat reference.');
    const pending = get(composerHandoff);
    if (pending?.isCurrent()) throw new Error('A reference is already waiting in chat. Insert or dismiss it before opening another.');
    const id = crypto.randomUUID();
    composerHandoff.set({ id, channelId, text, isCurrent, returned });
    return id;
}

const inserted = new Set<string>();
export function takeComposerHandoff(id: string, channelId: string): string | null {
    const pending = get(composerHandoff);
    if (!pending || pending.id !== id || pending.channelId !== channelId) return null;
    composerHandoff.set(null);
    if (!pending.isCurrent()) return null;
    if (pending.returned) inserted.add(id);
    return pending.text;
}

export function dismissComposerHandoff(id: string): void {
    composerHandoff.update(pending => pending?.id === id ? null : pending);
}

export function appendHandoffText(existing: string, reference: string, limit: number): string | null {
    const next = existing ? `${existing}\n\n${reference}` : reference;
    return limit > 0 && next.length > limit ? null : next;
}

/** An unsent message goes back into the message box of its room. False when no box there could take it now. */
export async function returnToComposer(channelId: string, text: string, returned: ReturnedMessage): Promise<boolean> {
    let id: string;
    try { id = stage(channelId, text, () => true, returned); } catch { return false; }
    await tick();
    dismissComposerHandoff(id);
    return inserted.delete(id);
}
