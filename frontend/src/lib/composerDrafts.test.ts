import { describe, expect, test } from 'bun:test';
import { ComposerDraftMemory, draftsGoAlong } from './composerDrafts';

describe('composer session drafts', () => {
  test('simultaneous center and dock editors do not cancel one another', () => {
    const memory = new ComposerDraftMemory<string>(() => 'realm');
    const center = memory.open('one', () => true, 'center');
    const dock = memory.open('one', () => true, 'dock');
    center.save('center'); dock.save('dock');
    expect(center.current()).toBe(true);
    expect(memory.open('one', () => true, 'center').initial).toBe('center');
    memory.remove('one');
    expect(dock.current()).toBe(false);
  });
  test('workspace remount restores text/files; channels remain independent', () => {
    const memory = new ComposerDraftMemory<{ text: string; files: object[] }>(() => 'server/account');
    const file = {};
    memory.open('one').save({ text: 'unfinished', files: [file] });
    expect(memory.open('two').initial).toBeUndefined();
    const restored = memory.open('one');
    expect(restored.initial?.text).toBe('unfinished');
    expect(restored.initial?.files[0]).toBe(file);
    restored.clear();
    expect(memory.open('one').initial).toBeUndefined();
  });
  test('retired editors cannot overwrite replacement drafts or clear them after an await', () => {
    const memory = new ComposerDraftMemory<string>(() => 'realm');
    const old = memory.open('channel'); old.save('old');
    const replacement = memory.open('channel'); replacement.save('new');
    old.save('late'); old.clear();
    expect(old.current()).toBe(false);
    expect(memory.open('channel').initial).toBe('new');
  });
  test('what a guest was writing is still there after the place was kept', () => {
    let realm = 'server/guest/9';
    const memory = new ComposerDraftMemory<string>(() => realm);
    const open = memory.open('one'); open.save('half a sentence');
    realm = 'server/user/9';
    draftsGoAlong();
    expect(open.current()).toBe(true);
    expect(memory.open('one').initial).toBe('half a sentence');
  });
  test('logout/server/account changes discard drafts and fence old work', () => {
    let realm: string | null = 'server/account';
    const memory = new ComposerDraftMemory<string>(() => realm);
    const old = memory.open('one'); old.save('private');
    realm = null;
    expect(old.current()).toBe(false);
    realm = 'server/account';
    expect(memory.open('one').initial).toBeUndefined();
    memory.open('one').save('private'); realm = 'other/account';
    expect(memory.open('one').initial).toBeUndefined();
  });
  test('revocation and re-add cannot revive a draft or old upload', () => {
    const memory = new ComposerDraftMemory<string>(() => 'realm');
    let allowed = true;
    const old = memory.open('group', () => allowed); old.save('private');
    allowed = false; memory.remove('group');
    allowed = true;
    old.save('late');
    expect(old.current()).toBe(false);
    expect(memory.open('group').initial).toBeUndefined();
  });
  test('an editor that opens before the one it replaces is gone takes over what is on its screen', () => {
    const memory = new ComposerDraftMemory<{ text: string; reply: string | null; files: object[] }>(() => 'realm');
    const file = {};
    const screen = { text: '', reply: null as string | null, files: [] as object[] };
    const docked = memory.open('one', () => true, 'dock');
    docked.hold(() => ({ ...screen }));
    screen.text = 'half a thought'; screen.reply = 'm1'; screen.files = [file];
    const floating = memory.open('one', () => true, 'dock');
    expect(floating.initial).toEqual({ text: 'half a thought', reply: 'm1', files: [file] });
    expect(floating.initial?.files[0]).toBe(file);
    // Its own end comes later and changes nothing any more.
    screen.text = 'late'; docked.save({ ...screen }); docked.release();
    expect(floating.read()?.text).toBe('half a thought');
    expect(memory.open('one', () => true, 'main').initial).toBeUndefined();
  });
  test('nothing is taken over from an editor that gave up its draft, lost access or belongs to another account', () => {
    let realm = 'first', allowed = true;
    const memory = new ComposerDraftMemory<string>(() => realm);
    const discarded = memory.open('one'); discarded.hold(() => 'typed'); discarded.clear(); discarded.release();
    expect(memory.open('one').initial).toBeUndefined();
    memory.open('two', () => allowed).hold(() => 'typed'); allowed = false;
    expect(memory.open('two').initial).toBeUndefined();
    memory.open('three').hold(() => 'typed'); realm = 'second';
    expect(memory.open('three').initial).toBeUndefined();
  });
  test('a send under way keeps settling into the draft that moved', () => {
    const memory = new ComposerDraftMemory<string>(() => 'realm');
    const docked = memory.open('one'); docked.hold(() => 'first second'); docked.save('first second');
    const sending = docked.beginSend()!;
    const floating = memory.open('one');
    expect(floating.isSending()).toBe(true);
    sending.settle((draft) => draft.replace('first ', '')); sending.finish();
    expect(floating.read()).toBe('second');
    expect(floating.isSending()).toBe(false);
  });
  test('a draft from another window goes into the open editor, or waits for the next one', () => {
    let realm: string | null = 'realm';
    const memory = new ComposerDraftMemory<string>(() => realm);
    const behind = (came: string) => (here?: string) => here === 'keep' ? null : [here, came].filter(Boolean).join(' ');
    expect(memory.bring('one', 'dock', behind('came'))).toBe(true);
    const editor = memory.open('one', () => true, 'dock');
    expect(editor.initial).toBe('came');
    let shown = 'typed';
    editor.hold(() => shown);
    editor.onSendState((_pending, update) => { if (update) editor.save(shown = update(shown)); });
    expect(memory.all()).toEqual([{ channel: 'one', surface: 'dock', value: 'typed' }]);
    expect(memory.bring('one', 'dock', behind('too'))).toBe(true);
    expect([shown, editor.read()]).toEqual(['typed too', 'typed too']);
    shown = 'keep';
    expect(memory.bring('one', 'dock', behind('late'))).toBe(false);
    expect(shown).toBe('keep');
    realm = null;
    expect(memory.bring('two', 'dock', behind('nobody’s'))).toBe(false);
    expect(memory.all()).toEqual([]);
  });
});
