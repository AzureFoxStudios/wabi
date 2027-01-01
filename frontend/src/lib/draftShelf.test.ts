import { afterEach, beforeEach, expect, mock, test } from 'bun:test';

mock.module('$app/environment', () => ({ browser: false, dev: false, building: false }));

class Box implements Storage {
	map = new Map<string, string>();
	full = false;
	get length() { return this.map.size; }
	key(index: number) { return [...this.map.keys()][index] ?? null; }
	getItem(key: string) { return this.map.get(key) ?? null; }
	setItem(key: string, value: string) { if (this.full) throw new Error('QuotaExceededError'); this.map.set(key, String(value)); }
	removeItem(key: string) { this.map.delete(key); }
	clear() { this.map.clear(); }
}
const local = new Box(), session = new Box();
const before = { localStorage: globalThis.localStorage, sessionStorage: globalThis.sessionStorage };
Object.assign(globalThis, { localStorage: local, sessionStorage: session });

let remembered = true, clear: (server: string) => void = () => {};
const stored: Record<string, number> = {};
mock.module('./authSession', () => ({
	signInIsRemembered: () => remembered,
	getStoredDbUserId: (server: string) => stored[server] ?? null,
	onAuthSessionCleared: (listener: (server: string) => void) => { clear = listener; return () => {}; }
}));
mock.module('./groupAccess', () => ({ groupContext: () => null }));

const { DraftShelf, eraseDrafts, keepDraftsNow, leaveDraftsToOtherWindow } = await import('./draftShelf');
const { ComposerDraftMemory } = await import('./composerDrafts');
type Words = { text: string; files?: number };
const shelf = () => new DraftShelf<Words>('test', ({ text }) => (text.trim() ? { text } : null), ({ text }: Words) => ({ text }), (draft) => !draft.files);
const server = 'https://home.example', me = JSON.stringify([server, 'user', '7']), other = JSON.stringify([server, 'user', '8']);
const drafts = () => [...local.map.keys(), ...session.map.keys()].filter((key) => key.startsWith('wabi.draft.v1:'));
/** The same app after a reload, or another window of it: nothing in memory. */
const opened = (realm: string | null = me) => new ComposerDraftMemory<Words>(() => realm, shelf());
/** Writes as another window would: an entry with another writer at the end of its name. */
function otherWindow(text: string, at: number, channel = 'room', tab = 'elsewhere') {
	const key = 'wabi.draft.v1:' + JSON.stringify([server, '7', 'test', channel, 'main', `w${at}`]);
	local.setItem(key, JSON.stringify({ at, tab, words: { text } }));
	return key;
}

beforeEach(() => { remembered = true; local.full = false; });
afterEach(() => { eraseDrafts(server, '7'); eraseDrafts(server, '8'); local.clear(); session.clear(); });
test.serial('words come back after a reload, and are gone once they are sent or discarded', () => {
	opened().open('room').save({ text: 'half a thought' });
	const after = opened().open('room');
	expect(after.initial).toEqual({ text: 'half a thought' });
	after.clear();
	expect(opened().open('room').initial).toBeUndefined();
	expect(drafts()).toEqual([]);
});
test.serial('a form that is empty again leaves nothing behind', () => {
	const form = opened().open('room');
	form.save({ text: 'x' }); keepDraftsNow();
	form.save({ text: ' ' }); keepDraftsNow();
	expect(drafts()).toEqual([]);
});
test.serial('only this account on this server sees it', () => {
	opened().open('room').save({ text: 'mine' });
	expect(opened(other).open('room').initial).toBeUndefined();
	expect(opened(JSON.stringify(['https://away.example', 'user', '7'])).open('room').initial).toBeUndefined();
	expect(opened().open('room', () => false).initial).toBeUndefined();
	expect(opened().open('room').initial).toEqual({ text: 'mine' });
});
test.serial('signing out erases it, also in a page that never opened the form, and leaves the next account alone', () => {
	opened().open('room').save({ text: 'mine' });
	opened(other).open('room').save({ text: 'theirs' });
	keepDraftsNow();
	stored[server] = 7;
	clear(server); // this window used 8 last
	expect(opened().open('room').initial).toEqual({ text: 'mine' });
	clear(server); // and now only the stored account says who it was
	expect(drafts()).toEqual([]);
});
test.serial('what still waits to be written is not written after the sign-out', () => {
	opened().open('room').save({ text: 'mine' });
	clear(server);
	keepDraftsNow();
	expect(drafts()).toEqual([]);
});
test.serial('a sign-in for this visit keeps it for this visit; a guest and private chats keep nothing', () => {
	remembered = false;
	opened().open('room').save({ text: 'mine' }); keepDraftsNow();
	expect([...local.map.keys()]).toEqual([]);
	expect(opened().open('room').initial).toEqual({ text: 'mine' });
	session.clear(); remembered = true;
	const guest = opened(JSON.stringify([server, 'guest', 'abc']));
	guest.open('room').save({ text: 'visit' });
	const chats = opened();
	for (const room of ['dm-1-2', 'dm_1_2', 'group-5']) chats.open(room).save({ text: 'secret' });
	keepDraftsNow();
	expect(drafts()).toEqual([]);
	expect(guest.wouldBeLost()).toBe(true);
	expect(chats.wouldBeLost()).toBe(true);
	expect(guest.keeps('room')).toBe(false);
});
test.serial('another window in the same place is never written over', () => {
	const mine = opened().open('room');
	mine.save({ text: 'first' }); keepDraftsNow();
	const theirs = otherWindow('second', Date.now() + 1000);
	mine.save({ text: 'first and more' }); keepDraftsNow();
	expect(local.getItem(theirs)).not.toBeNull();
	// Own words first. Once they are sent, the others come up.
	const again = opened().open('room');
	expect(again.initial).toEqual({ text: 'first and more' });
	again.clear();
	expect(opened().open('room').initial).toEqual({ text: 'second' });
});
test.serial('words taken over from another window go with the change, unless that window wrote on', () => {
	const first = otherWindow('theirs', 1000);
	const here = opened().open('room');
	expect(here.initial).toEqual({ text: 'theirs' });
	here.save({ text: 'theirs' }); keepDraftsNow();
	expect(drafts()).toEqual([first]); // only looked at
	here.save({ text: 'theirs, changed' }); keepDraftsNow();
	expect(local.getItem(first)).toBeNull();
	here.clear();
	const second = otherWindow('again', 2000);
	const there = opened().open('room');
	otherWindow('again, and on', 2000);
	there.clear();
	expect(local.getItem(second)).toContain('and on');
});
test.serial('a full device says so: the page asks before it is left, and the old words stay', () => {
	const memory = opened(), form = memory.open('room');
	form.save({ text: 'one' }); keepDraftsNow();
	expect(memory.wouldBeLost()).toBe(false);
	expect(memory.keeps('room')).toBe(true);
	local.full = true;
	form.save({ text: 'one two' }); keepDraftsNow();
	expect(memory.wouldBeLost()).toBe(true);
	expect(memory.keeps('room')).toBe(false);
	expect(opened().open('room').initial).toEqual({ text: 'one' });
	local.full = false;
	form.save({ text: 'one two' });
	expect(memory.wouldBeLost()).toBe(false);
});
test.serial('a chosen picture is not on the device, so leaving would lose it', () => {
	const memory = opened();
	memory.open('room').save({ text: '', files: 1 });
	expect(memory.wouldBeLost()).toBe(true);
});
test.serial('the places of a room, what waits there, and throwing it away from outside', () => {
	const memory = opened();
	memory.open('room', undefined, 'a').save({ text: 'one' });
	memory.open('room', undefined, 'b').save({ text: '' });
	memory.open('else', undefined, 'c').save({ text: 'two' });
	expect(memory.places('room')).toEqual(['a']);
	expect(opened().places('room')).toEqual(['a']);
	const after = opened();
	expect(after.peek('room', 'a')).toEqual({ text: 'one' });
	after.drop('room', 'a');
	expect(opened().places('room')).toEqual([]);
	opened().remove('else');
	expect(drafts()).toEqual([]);
});
test.serial('a window whose words went to another one leaves none behind', () => {
	otherWindow('taken', 1000);
	opened().open('room'); // takes them over without a change
	opened().open('two').save({ text: 'typed here' });
	opened().open('three').save({ text: 'not sent along' });
	leaveDraftsToOtherWindow('else', [{ channel: 'two', surface: 'main' }]);
	expect(drafts()).toHaveLength(3);
	leaveDraftsToOtherWindow('test', [{ channel: 'two', surface: 'main' }]);
	// What was only looked at belongs to the other window, which writes it anew as it takes it.
	expect(opened().open('room').initial).toEqual({ text: 'taken' });
	expect(opened().open('two').initial).toBeUndefined();
	expect(opened().open('three').initial).toEqual({ text: 'not sent along' });
});
test.serial('looking at what waits takes nothing from the window it belongs to', () => {
	const theirs = otherWindow('theirs', 1000);
	const here = opened();
	expect(here.peek('room', 'main')).toEqual({ text: 'theirs' });
	const form = here.open('room', undefined, 'aside');
	form.save({ text: 'mine' }); keepDraftsNow(); form.clear();
	expect(drafts()).toEqual([theirs]);
});
test.serial('a closed form holds no copy: what another window did with the words counts', () => {
	const memory = opened(), form = memory.open('room');
	form.save({ text: 'begun here' });
	form.release();
	expect(memory.peek('room', 'main')).toEqual({ text: 'begun here' });
	local.clear(); // the other window went on with it and sent it
	expect(memory.places('room')).toEqual([]);
	expect(memory.open('room').initial).toBeUndefined();
	// A form that was opened and closed empty hides nothing either.
	const empty = memory.open('two');
	empty.save({ text: '' }); empty.release();
	otherWindow('theirs', 1000, 'two');
	expect(memory.places('two')).toEqual(['main']);
	expect(memory.open('two').initial).toEqual({ text: 'theirs' });
});
test.serial('words that live only in this tab, or with a picture, stay in the page when the form closes', () => {
	const memory = opened();
	const picture = memory.open('room');
	picture.save({ text: 'look', files: 1 }); picture.release();
	expect(memory.open('room').initial).toEqual({ text: 'look', files: 1 });
	remembered = false;
	const visit = memory.open('two');
	visit.save({ text: 'visit' }); visit.release();
	expect(memory.all().map(({ value }) => value.text)).toContain('visit');
});
test.serial('an open form writes its words again when another window took them away', () => {
	const memory = opened();
	memory.open('room').save({ text: 'Buy milk' }); keepDraftsNow();
	local.clear(); // the other window took them over and wrote something else
	otherWindow('Call Bob', Date.now() + 1000);
	expect(memory.wouldBeLost()).toBe(false);
	expect(drafts()).toHaveLength(2);
	expect([...local.map.values()].join()).toContain('Buy milk');
});
test.serial('sending an empty or untouched form leaves the words of another window alone', () => {
	const form = opened().open('room');
	form.save({ text: '' });
	const theirs = otherWindow('theirs', 1000);
	form.clear();
	expect(drafts()).toEqual([theirs]);
});
test.serial('thrown away from outside, an open form goes on from there', () => {
	const memory = opened(), form = memory.open('room');
	form.save({ text: 'one' });
	memory.drop('room', 'main');
	expect(drafts()).toEqual([]);
	form.save({ text: 'two' }); keepDraftsNow();
	expect(opened().open('room').initial).toEqual({ text: 'two' });
});
test.serial('words that come back from a window of their own meet what is on the device', () => {
	opened().open('room').save({ text: 'here' }); keepDraftsNow();
	const main = opened();
	expect(main.bring('room', 'main', (here) => ({ text: `${here?.text} and there` }))).toBe(true);
	expect(opened().open('room').initial).toEqual({ text: 'here and there' });
	expect(drafts()).toHaveLength(1);
});
test.serial('a damaged entry is thrown out and the one before it counts', () => {
	const broken = otherWindow('x', 9000);
	local.setItem(broken, JSON.stringify({ at: 9000, tab: 'elsewhere', words: null }));
	otherWindow('good', 1000);
	expect(opened().open('room').initial).toEqual({ text: 'good' });
	expect(local.getItem(broken)).toBeNull();
});
test.serial('words that come back from another window get an entry here, also when they are the same', () => {
	const memory = opened();
	memory.open('room').save({ text: 'the same' }); keepDraftsNow();
	const gone = drafts()[0];
	local.removeItem(gone); // the other window gives up its own after it handed them over
	expect(memory.bring('room', 'main', () => ({ text: 'the same' }))).toBe(true);
	expect(drafts()).toHaveLength(1);
	expect(opened().open('room').initial).toEqual({ text: 'the same' });
});
test.serial('signing out in another window leaves nothing that could be written again', () => {
	const form = opened().open('room');
	form.save({ text: 'mine' }); keepDraftsNow();
	local.clear(); // the other window erased it first
	stored[server] = 7;
	clear(server);
	keepDraftsNow();
	expect(drafts()).toEqual([]);
});
test.serial('the browser gets its own storage back', () => { Object.assign(globalThis, before); });
