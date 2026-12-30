import type { ComposerDraft } from './composerDraftState';
import type { MessageEntity } from './socket-types';

/** The words once `sent` has left them and `rest` stands in its place. Writing that was added behind it on the
 * way stays; the sent text itself goes, or it would be sent again with the next message. Null: other words by now. */
function wordsAfter(draft: ComposerDraft, sent: string, rest = '', restEntities: MessageEntity[] = []): Pick<ComposerDraft, 'text' | 'entities'> | null {
  const added = sent && draft.text.startsWith(sent) ? draft.text.slice(sent.length) : '';
  if (draft.text !== sent && !added) return null;
  const kept = rest ? added : added.trimStart();
  const shift = rest.length + kept.length - draft.text.length;
  const addedEntities = draft.entities
    .filter(entity => entity.start >= draft.text.length - kept.length)
    .map(entity => ({ ...entity, start: entity.start + shift, end: entity.end + shift }));
  return { text: rest + kept, entities: [...restEntities, ...addedEntities] };
}

/** Compare the source text before consuming a handoff; later edits belong to
 * the user. A newly chosen reply/spoiler must not be cleared by an old send. */
export function settleComposerText(draft: ComposerDraft, update: {
  expectedText: string; text: string; entities: MessageEntity[];
  replyId?: string; spoiler: boolean; clearSpoiler: boolean;
}): ComposerDraft {
  const words = wordsAfter(draft, update.expectedText, update.text, update.entities);
  if (!words) return draft;
  return { ...draft, ...words,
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
  const albumUnchanged = files.length === 0 && draft.createAlbum === submitted.createAlbum &&
    draft.albumName === submitted.albumName && draft.album?.id === submitted.album?.id;
  return { ...draft, files, ...wordsAfter(draft, submitted.text),
    reply: draft.reply?.id === submitted.reply?.id ? null : draft.reply,
    // The mark is the card's: with files still waiting in it, they would go out uncovered.
    spoiler: clearSpoiler && !files.length && draft.spoiler === submitted.spoiler ? false : draft.spoiler,
    createAlbum: albumUnchanged ? false : draft.createAlbum,
    albumName: albumUnchanged ? '' : draft.albumName,
    album: albumUnchanged ? null : draft.album };
}

/** A GIF or a sticker went out, with the words of the field (`text`) or of its own line (`gifCaption`) if it took
 * any. Words and files that stay behind keep the cover that was chosen for them. */
export function settleComposerExtra(draft: ComposerDraft, sent: {
  text?: string; gifCaption?: string; replyId?: string; spoiler: boolean; clearSpoiler: boolean;
}): ComposerDraft {
  const tookText = sent.text !== undefined && draft.text === sent.text;
  const text = tookText ? '' : draft.text;
  return { ...draft, text, entities: tookText ? [] : draft.entities,
    gifCaption: sent.gifCaption !== undefined && draft.gifCaption === sent.gifCaption ? '' : draft.gifCaption,
    reply: draft.reply?.id === sent.replyId ? null : draft.reply,
    spoiler: sent.clearSpoiler && !text && !draft.files.length && draft.spoiler === sent.spoiler ? false : draft.spoiler };
}

/** A photo or recording sent from its own dialog goes at once and alone. What waits in the card, or an
 * edit, keeps its words, reply and album; a line for Wabi (`forWabi`) stays in the field as well. A cover
 * chosen for the card covers the capture too. */
export function captureDraft(draft: ComposerDraft, file: File, forWabi = false): ComposerDraft {
  const alone = { ...draft, files: [file], createAlbum: false, albumName: '', album: null };
  if (draft.files.length || draft.editing) return { ...alone, text: '', entities: [], reply: null };
  return forWabi ? { ...alone, text: '', entities: [] } : alone;
}

/** The edit was saved: its field is empty again, also in an editor that was opened anew meanwhile. Words changed since stay. */
export function settleComposerEdit(draft: ComposerDraft, submitted: ComposerDraft): ComposerDraft {
  return draft.editing?.id === submitted.editing?.id && draft.text === submitted.text
    ? { ...draft, editing: null, text: '', entities: [] } : draft;
}
