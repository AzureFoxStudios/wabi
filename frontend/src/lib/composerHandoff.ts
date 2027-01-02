import { getContext, setContext, tick } from 'svelte';
import { get, writable } from 'svelte/store';
import type { MessageEntity } from './socket-types';
import { Told } from './workspaces/said';

/** What comes back with a message its writer takes back: what it answered, its marked places, and that it was covered. */
export interface ReturnedMessage { replyTo?: string; entities?: MessageEntity[]; isSpoiler?: boolean; }
/** `box`: only for that one, see `ownBox`. */
export interface ComposerHandoff { id: string; channelId: string; text: string; isCurrent: () => boolean; returned?: ReturnedMessage; box?: object; }
export const composerHandoff = writable<ComposerHandoff | null>(null);

/** So much text, in characters, can be handed to a message box at once. */
export const MAX_HANDOFF = 8192;
/** A one-shot insertion, not a send operation. Existing text and attachments remain owned by the composer. */
export function stageComposerHandoff(channelId: string, text: string, isCurrent: () => boolean): void {
    if (text.length > MAX_HANDOFF) throw new Error('Invalid or oversized chat reference.');
    stage(channelId, text, isCurrent);
}

function stage(channelId: string, text: string, isCurrent: () => boolean, returned?: ReturnedMessage, box?: object): string {
    if (!isCurrent()) throw new Told('The account or server changed before opening chat.', 'office.discuss.other_account');
    if (!channelId || !text.trim()) throw new Error('Invalid or oversized chat reference.');
    const pending = get(composerHandoff);
    if (pending?.isCurrent()) throw new Told('A reference is already waiting in chat. Insert or dismiss it before opening another.', 'office.discuss.waiting');
    const id = crypto.randomUUID();
    composerHandoff.set({ id, channelId, text, isCurrent, returned, box });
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

const OWN_BOX = {};
/** For a view, while it is being made: its rows and its message box belong together, also when the same room is open a second time. */
export const holdOwnBox = (): void => { setContext(OWN_BOX, {}); };
/** For a row in it, or the box itself, while that is being made. Undefined in a view that has no box of its own. */
export const ownBox = (): object | undefined => getContext(OWN_BOX);

/** An unsent message goes back into the message box of its room: into `box`, or without one into whichever is there. False when that could not take it now. */
export async function returnToComposer(channelId: string, text: string, returned: ReturnedMessage, box?: object): Promise<boolean> {
    let id: string;
    try { id = stage(channelId, text, () => true, returned, box); } catch { return false; }
    await tick();
    dismissComposerHandoff(id);
    return inserted.delete(id);
}
