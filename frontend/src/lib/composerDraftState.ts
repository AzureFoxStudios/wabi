import { ComposerDraftMemory } from './composerDrafts';
import { getAuthToken, getGuestSessionId, isGuestToken, onAuthSessionCleared } from './authSession';
import { groupContext, groupMembership } from './groupAccess';
import { getServerUrl, normalizeServerUrl } from './serverUrl';
import { currentUser } from './presenceIdentity';
import type { Message, MessageEntity } from './socket-types';
import type { MediaAlbum } from './api';

export type ComposerDraft = {
  text: string; gifCaption: string; entities: MessageEntity[];
  files: File[]; spoiler: boolean; createAlbum: boolean; albumName: string;
  /** The album the files go into. Null for a new one called `albumName`. */
  album: Pick<MediaAlbum, 'id' | 'name'> | null;
  reply: Message | null; editing: Message | null;
};
/** A draft of nothing but words. */
export const draftOf = (text: string): ComposerDraft => ({
  text, gifCaption: '', entities: [], files: [], spoiler: false, createAlbum: false, albumName: '', album: null, reply: null, editing: null
});
export function composerDraftRealm(): string | null {
  const account = groupContext();
  // A guest has a number on the server too, but it ends with the visit: nothing of theirs is kept.
  if (account) return JSON.stringify([account.server, isGuestToken(getAuthToken()) ? 'guest' : 'user', account.account]);
  const guest = getGuestSessionId();
  return guest ? JSON.stringify([normalizeServerUrl(getServerUrl()), 'guest', guest]) : null;
}
export const composerDrafts = new ComposerDraftMemory<ComposerDraft>(composerDraftRealm);
/** What stays of a draft when somebody goes out of a live room: nothing as it was said there. A message they were rewriting is theirs as far as they got. */
export function ownWords(draft: ComposerDraft): ComposerDraft {
  const asSaid = draft.editing && draft.text.trim() === draft.editing.text?.trim();
  return { ...draft, reply: null, editing: null, ...(asSaid ? { text: '', entities: [] } : {}) };
}
/** The same for every message field of a room, once the visit there is over. */
export function keepOwnWords(channelId: string): void {
  for (const { channel, surface, value } of composerDrafts.all()) {
    if (channel === channelId && (value.reply || value.editing)) composerDrafts.bring(channel, surface, here => here ? ownWords(here) : null);
  }
}
onAuthSessionCleared(server => {
  if (normalizeServerUrl(server) === normalizeServerUrl(getServerUrl())) composerDrafts.clear();
});
groupMembership.onRevoked(({ channelId }) => composerDrafts.remove(channelId));
groupMembership.onContextChanged(() => composerDrafts.clear());
let previousIdentity: string | null = null;
currentUser.subscribe(user => {
  const identity = user ? String(user.dbUserId || user.id) : null;
  if (identity !== previousIdentity) composerDrafts.clear();
  previousIdentity = identity;
});
