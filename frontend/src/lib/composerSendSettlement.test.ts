import { describe, expect, test } from 'bun:test';
import { ComposerDraftMemory } from './composerDrafts';
import { sendComposerBatch } from './composerSendBatch';
import { captureDraft, settleComposerEdit, settleComposerExtra, settleComposerUpload } from './composerSendSettlement';
import type { ComposerDraft } from './composerDraftState';
import type { MessageEntity } from './socket-types';

const attachment = () => new File(['same bytes'], 'attachment.txt', { type: 'text/plain', lastModified: 1 });
const draft = (files: File[]): ComposerDraft => ({ text: 'caption', gifCaption: '', entities: [], files,
  spoiler: true, createAlbum: true, albumName: 'Submitted album', album: { id: 7, name: 'Trips' },
  reply: { id: 'submitted-reply' } as ComposerDraft['reply'], editing: null });

describe('attachment handoff settlement', () => {
  test('consumes accepted attachments and their unchanged caption/reply/album choices', () => {
    const submitted = draft([attachment()]);
    const settled = settleComposerUpload(submitted, submitted, true);
    expect(settled.files).toEqual([]);
    expect(settled.text).toBe('');
    expect(settled.reply).toBeNull();
    expect(settled.spoiler).toBe(false);
    expect(settled).toMatchObject({ createAlbum: false, albumName: '', album: null });
    expect(submitted.files.length).toBe(1);
  });

  test('does not confuse a replacement File with an identical name, bytes, size or timestamp', () => {
    const submitted = draft([attachment()]);
    const replacement = attachment();
    const newer = { ...submitted, text: 'next caption', files: [replacement],
      reply: { id: 'next-reply' } as ComposerDraft['reply'], spoiler: false, albumName: 'Next album' };
    const settled = settleComposerUpload(newer, submitted, true);
    expect(settled.files[0]).toBe(replacement);
    expect(settled.text).toBe('next caption');
    expect(settled.reply?.id).toBe('next-reply');
    expect(settled.spoiler).toBe(false);
    expect(settled.albumName).toBe('Next album');
  });

  test('removes only accepted files after appending another selection and preserves locked spoilers', () => {
    const submitted = draft([attachment()]);
    const appended = attachment();
    const settled = settleComposerUpload({ ...submitted, files: [...submitted.files, appended] }, submitted, false);
    expect(settled.files).toEqual([appended]);
    expect(settled.spoiler).toBe(true);
    expect(settled).toMatchObject({ createAlbum: true, album: { id: 7 } });
    // Another album was chosen while the files went up.
    expect(settleComposerUpload({ ...submitted, album: null }, submitted, true)).toMatchObject({ files: [], createAlbum: true });
  });

  test('what was typed behind the caption on the way stays without it, with the places marked in it', () => {
    const submitted = draft([attachment()]);
    const place = (start: number, end: number) => ({ kind: 'channel', start, end, targetId: 'hall', label: '#hall' }) as unknown as MessageEntity;
    const typed = { ...submitted, text: 'caption\nand then #hall', entities: [place(0, 7), place(17, 22)] };
    expect(settleComposerUpload(typed, submitted, true)).toMatchObject({ files: [], text: 'and then #hall', entities: [{ start: 9, end: 14 }] });
    // The caption was taken out of the field meanwhile: all of it is the next message.
    expect(settleComposerUpload(typed, { ...submitted, text: '' }, true)).toMatchObject({ files: [], text: typed.text });
  });

  test('a pending attachment blocks the remounted editor and settles its files after acceptance', async () => {
    const memory = new ComposerDraftMemory<ComposerDraft>(() => 'realm');
    const submitted = draft([attachment()]);
    const old = memory.open('channel'); old.save(submitted);
    const transaction = old.beginSend()!;
    let release!: (result: { ok: boolean }) => void;
    const run = sendComposerBatch({ payloads: [submitted], canContinue: old.current,
      send: () => new Promise(resolve => release = resolve),
      accepted: () => transaction.settle(value => settleComposerUpload(value, submitted, true)) });
    const replacement = memory.open('channel');
    let visible = replacement.initial!;
    const unsubscribe = replacement.onSendState((_pending, update) => { if (update) visible = update(visible); });
    expect(replacement.isSending()).toBe(true);
    expect(replacement.beginSend()).toBeNull();
    release({ ok: true });
    expect(await run).toEqual({ sent: 1 });
    transaction.finish();
    expect(visible.files).toEqual([]);
    expect(visible.text).toBe('');
    expect(replacement.read()?.files).toEqual([]);
    expect(replacement.isSending()).toBe(false);
    unsubscribe();
  });

  test('failed handoff preserves files/caption/reply for a remounted editor to retry', async () => {
    const memory = new ComposerDraftMemory<ComposerDraft>(() => 'realm');
    const submitted = draft([attachment()]);
    const old = memory.open('channel'); old.save(submitted);
    const transaction = old.beginSend()!;
    let release!: (result: { ok: boolean; reason: string }) => void;
    const run = sendComposerBatch({ payloads: [submitted], canContinue: old.current,
      send: () => new Promise(resolve => release = resolve),
      accepted: () => transaction.settle(value => settleComposerUpload(value, submitted, true)) });
    const replacement = memory.open('channel');
    release({ ok: false, reason: 'queue_failed' });
    expect(await run).toEqual({ sent: 0, reason: 'queue_failed' });
    transaction.finish();
    expect(replacement.read()).toBe(submitted);
    expect(replacement.isSending()).toBe(false);
  });
});

describe('a photo or recording from its own dialog', () => {
  const recording = new File(['sound'], 'audio.weba', { type: 'audio/webm' });

  test('goes alone, and what waits in the card keeps its words, reply, cover and album', () => {
    const waiting = draft([attachment(), attachment()]);
    const sent = captureDraft(waiting, recording);
    expect(sent.files[0]).toBe(recording);
    expect(sent.files.length).toBe(1);
    expect(sent).toMatchObject({ text: '', reply: null, createAlbum: false, album: null });
    // The card is covered, so the photo taken for it is too.
    expect(sent.spoiler).toBe(true);
    expect(settleComposerUpload({ ...waiting, files: [...waiting.files, recording] }, sent, true)).toEqual(waiting);
  });

  test('takes the typed words along when nothing else waits', () => {
    const typed = draft([]);
    const sent = captureDraft(typed, recording);
    expect(sent.text).toBe('caption');
    expect(settleComposerUpload({ ...typed, files: [recording] }, sent, true)).toMatchObject({ files: [], text: '', reply: null, spoiler: false });
  });

  test('leaves a line for Wabi in the field', () => {
    const line = { ...draft([]), text: '/pay 5 pizza' };
    const sent = captureDraft(line, recording, true);
    expect(sent).toMatchObject({ files: [recording], text: '', reply: { id: 'submitted-reply' } });
    expect(settleComposerUpload({ ...line, files: [recording] }, sent, true)).toMatchObject({ files: [], text: '/pay 5 pizza' });
  });

  test('leaves an edit alone', () => {
    const edit = { ...draft([]), text: 'half an edit', reply: null, editing: { id: 'mine' } as ComposerDraft['editing'] };
    const sent = captureDraft(edit, recording);
    expect(sent.text).toBe('');
    expect(settleComposerUpload({ ...edit, files: [recording] }, sent, true)).toMatchObject({ files: [], text: 'half an edit', editing: { id: 'mine' } });
  });
});

test('files that still wait in the card stay covered when the ones before them have gone out', () => {
  const submitted = draft([attachment()]);
  const later = attachment();
  expect(settleComposerUpload({ ...submitted, files: [...submitted.files, later] }, submitted, true)).toMatchObject({ files: [later], spoiler: true });
});

describe('a GIF or a sticker', () => {
  const sent = { replyId: 'submitted-reply', spoiler: true, clearSpoiler: true };

  test('takes the words that went along, and their cover', () => {
    expect(settleComposerExtra(draft([]), { ...sent, text: 'caption' })).toMatchObject({ text: '', reply: null, spoiler: false });
    expect(settleComposerExtra({ ...draft([]), text: '', gifCaption: 'look' }, { ...sent, gifCaption: 'look' })).toMatchObject({ gifCaption: '', spoiler: false });
  });

  test('leaves what waits its words and its cover', () => {
    const card = draft([attachment()]);
    expect(settleComposerExtra(card, sent)).toMatchObject({ files: card.files, text: 'caption', spoiler: true });
    expect(settleComposerExtra({ ...card, text: '' }, sent).spoiler).toBe(true);
    // Its writer went on while it was on its way.
    expect(settleComposerExtra({ ...draft([]), text: 'caption, and more' }, { ...sent, text: 'caption' })).toMatchObject({ text: 'caption, and more', reply: null, spoiler: true });
    // In a room that covers everything the mark stays anyway.
    expect(settleComposerExtra({ ...draft([]), text: '' }, { ...sent, clearSpoiler: false }).spoiler).toBe(true);
  });
});

describe('an edit in the message box', () => {
  const editing = (text: string, id = 'm1'): ComposerDraft => ({ ...draft([]), text, editing: { id, text: 'teh cat' } as ComposerDraft['editing'] });

  test('is over once it is saved, also for whoever left the room meanwhile', () => {
    const memory = new ComposerDraftMemory<ComposerDraft>(() => 'realm');
    const before = memory.open('channel');
    const submitted = editing('the cat');
    before.save(submitted);
    const transaction = before.beginSend()!;
    transaction.settle(value => settleComposerEdit(value, submitted));
    transaction.finish();
    expect(memory.open('channel').initial).toMatchObject({ editing: null, text: '', reply: { id: 'submitted-reply' } });
  });

  test('stays open for words changed since, and leaves another edit alone', () => {
    for (const later of [editing('the cat sat'), editing('the cat', 'm2')]) expect(settleComposerEdit(later, editing('the cat'))).toBe(later);
  });
});
