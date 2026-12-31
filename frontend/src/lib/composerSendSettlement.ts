import type { ComposerDraft } from './composerDraftState';
import type { MessageEntity } from './socket-types';

/** Compare the source text before consuming a handoff; later edits belong to
 * the user. A newly chosen reply/spoiler must not be cleared by an old send. */
export function settleComposerText(draft: ComposerDraft, update: {
  expectedText: string; text: string; entities: MessageEntity[];
  replyId?: string; spoiler: boolean; clearSpoiler: boolean;
}): ComposerDraft {
  // Writing that was added behind the sent text while it was on its way stays; the sent text
  // itself goes, or it would be sent again with the next message.
  const added = update.expectedText && draft.text.startsWith(update.expectedText)
    ? draft.text.slice(update.expectedText.length) : '';
  if (draft.text !== update.expectedText && !added) return draft;
  const kept = update.text ? added : added.trimStart();
  const shift = update.text.length + kept.length - draft.text.length;
  const addedEntities = draft.entities
    .filter(entity => entity.start >= draft.text.length - kept.length)
    .map(entity => ({ ...entity, start: entity.start + shift, end: entity.end + shift }));
  return { ...draft, text: update.text + kept, entities: [...update.entities, ...addedEntities],
    reply: draft.reply?.id === update.replyId ? null : draft.reply,
    spoiler: update.clearSpoiler && draft.spoiler === update.spoiler ? false : draft.spoiler };
}

/** Consume only the File objects that reached the message-store handoff.
 * Files selected later (even with the same name/size) and newer caption/reply
 * choices belong to the next draft, including in a remounted editor. */
export function settleComposerUpload(
  draft: ComposerDraft, submitted: ComposerDraft, clearSpoiler: boolean
): ComposerDraft {
  const acceptedFiles = new Set(submitted.files);
  const files = draft.files.filter(file => !acceptedFiles.has(file));
  const captionUnchanged = draft.text === submitted.text;
  const albumUnchanged = files.length === 0 && draft.createAlbum === submitted.createAlbum &&
    draft.albumName === submitted.albumName;
  return { ...draft, files,
    text: captionUnchanged ? '' : draft.text,
    entities: captionUnchanged ? [] : draft.entities,
    reply: draft.reply?.id === submitted.reply?.id ? null : draft.reply,
    spoiler: clearSpoiler && draft.spoiler === submitted.spoiler ? false : draft.spoiler,
    createAlbum: albumUnchanged ? false : draft.createAlbum,
    albumName: albumUnchanged ? '' : draft.albumName };
}

/** The edit was saved: its field is empty again, also in an editor that was opened anew meanwhile. Words changed since stay. */
export function settleComposerEdit(draft: ComposerDraft, submitted: ComposerDraft): ComposerDraft {
  return draft.editing?.id === submitted.editing?.id && draft.text === submitted.text
    ? { ...draft, editing: null, text: '', entities: [] } : draft;
}
