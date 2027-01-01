import { beforeEach, expect, mock, test } from 'bun:test';

// What was typed in a window of its own is put behind what is typed in the main one, never over it.

let realm: string | null = 'mine';
const { ComposerDraftMemory } = await import('$lib/composerDrafts');
const memory = () => new ComposerDraftMemory<any>(() => realm);
const composerDrafts = memory(), forumDrafts = memory(), wikiDrafts = memory();
mock.module('$lib/composerDraftState', () => ({ composerDraftRealm: () => realm, composerDrafts, ownWords: (draft: any) => ({ ...draft, reply: null, editing: null, ...(draft.editing?.text === draft.text ? { text: '' } : {}) }) }));
mock.module('$lib/forumDraftState', () => ({ forumDrafts }));
mock.module('$lib/wikiDraftState', () => ({ wikiDrafts }));
const { draftsToMove, hasUnsent, takeDrafts } = await import('./windowDrafts');
const { enterRoom, leaveRoom } = await import('$lib/historyRuns');
const { upAlready } = await import('$lib/components/chat/upAlready');

const message = (more = {}) => ({ text: '', gifCaption: '', entities: [], files: [], spoiler: false, createAlbum: false, albumName: '', reply: null, editing: null, ...more });
const page = (more = {}) => ({ selectedPageId: null, editMode: false, editTitle: '', editBody: '', editSavedTitle: '', editSavedBody: '', showNewPage: false, newPageTitle: '', newPageBody: '', newPageParentId: null, ...more });
const at = (memory: typeof composerDrafts, value: unknown, surface = 'panel') => memory.open('c1', () => true, surface).save(value);
const file = new File(['shelf one'], 'plan.txt');

beforeEach(() => { realm = 'mine'; for (const one of [composerDrafts, forumDrafts, wikiDrafts]) one.clear(); });

test('nothing typed is nothing to ask about', () => {
	at(composerDrafts, message({ text: '  ' }));
	at(composerDrafts, message({ text: 'as it was', editing: { id: 'm1', text: 'as it was' } }), 'dm-right');
	at(forumDrafts, { title: '', body: '', category: 'news', files: [], uploaded: [] });
	at(wikiDrafts, page({ selectedPageId: 'p1', editMode: true, editTitle: 'Kiln', editSavedTitle: 'Kiln' }));
	expect([hasUnsent(), draftsToMove(false)]).toEqual([false, null]);
});

test('a wiki page that was only filed somewhere else, and not saved, would be missed', () => {
	const editing = { selectedPageId: 'p1', editMode: true, editParentId: 'p2', editSavedParentId: 'p2' };
	at(wikiDrafts, page(editing));
	expect(hasUnsent()).toBe(false);
	at(wikiDrafts, page({ ...editing, editParentId: '' }));
	expect(hasUnsent()).toBe(true);
	// A draft from before pages could be moved knows of no place, which is no change.
	at(wikiDrafts, page({ ...editing, editParentId: undefined, editSavedParentId: undefined }));
	expect(hasUnsent()).toBe(false);
});

test('a message goes behind the one that is there, with its mentions, reply and files', () => {
	const place = (start: number) => ({ type: 'place', start, end: start + 4, label: 'Kiln' });
	at(composerDrafts, message({ text: 'At Kiln now', entities: [place(3)], reply: { id: 'm2' }, files: [file] }));
	const moved = draftsToMove(false)!;
	composerDrafts.clear();
	at(composerDrafts, message({ text: 'First' }));
	expect(takeDrafts(moved)).toBe(true);
	expect(composerDrafts.all()[0].value).toEqual(message({ text: 'First\n\nAt Kiln now', entities: [place(10)], reply: { id: 'm2' }, files: [file] }));
});

test('words for a GIF go behind the ones there, the chosen album counts, and a file still knows what the server has of it', () => {
	const known = { upload: { fileUrl: '/uploads/1-plan.txt' }, albums: new Map([[4, { name: 'Summer' }]]) };
	upAlready.set(file, known as never);
	const chosen = { createAlbum: true, albumName: 'Summer', album: { id: 4, name: 'Summer' } };
	at(composerDrafts, message({ gifCaption: 'so tired', files: [file], ...chosen }));
	const moved = draftsToMove(false)!;
	// In the other window it is a copy, so another file.
	const copy = new File(['shelf one'], 'plan.txt');
	(moved.drafts[0].draft as { files: File[] }).files = [copy];
	composerDrafts.clear();
	at(composerDrafts, message({ gifCaption: 'me today' }));
	expect(takeDrafts(moved)).toBe(true);
	expect(composerDrafts.all()[0].value).toEqual(message({ gifCaption: 'me today so tired', files: [copy], ...chosen }));
	expect(upAlready.get(copy)).toEqual(known as never);
	// An album that is chosen here stays the chosen one, and the same words are not said twice.
	composerDrafts.clear();
	at(composerDrafts, message({ gifCaption: 'so tired, me today', createAlbum: true, albumName: 'Autumn', album: null }));
	expect(takeDrafts(moved)).toBe(true);
	expect(composerDrafts.all()[0].value).toMatchObject({ gifCaption: 'so tired, me today', albumName: 'Autumn', album: null });
});

test('out of a live room only words go along that were not said there yet', () => {
	at(composerDrafts, message({ text: 'mine', reply: { id: 'live_1' } }));
	at(composerDrafts, message({ text: 'said otherwise', editing: { id: 'live_2', text: 'said' } }), 'dm-right');
	at(composerDrafts, message({ text: 'as it was', reply: { id: 'live_1' }, editing: { id: 'live_3', text: 'as it was' } }), 'tray');
	const go = () => draftsToMove(false)!.drafts.map(({ draft }: any) => [draft.text, draft.reply?.id, draft.editing?.id]);
	enterRoom('c1');
	expect(go()).toEqual([['mine', undefined, undefined], ['said otherwise', undefined, undefined]]);
	leaveRoom('c1');
	expect(go()).toEqual([['mine', 'live_1', undefined], ['said otherwise', undefined, 'live_2']]);
});

test('an answer in the forum too; a wiki page that would push another one out stays where it is', () => {
	at(forumDrafts, { title: '', body: 'two', category: 'news', files: [], uploaded: [] }, 'panel:t1');
	const moved = draftsToMove(false)!;
	at(forumDrafts, { title: 'Shelves', body: 'one', category: '', files: [], uploaded: [] }, 'panel:t1');
	expect(takeDrafts(moved)).toBe(true);
	expect(forumDrafts.all()[0].value).toMatchObject({ title: 'Shelves', body: 'one\n\ntwo' });
	// Both windows began with the same words, and one went on.
	for (const [here, came, both] of [['two', 'two', 'two'], ['two', 'two and more', 'two and more'], ['two and more', 'two', 'two and more']]) {
		forumDrafts.clear();
		at(forumDrafts, { title: '', body: came, category: '', files: [], uploaded: [] }, 'panel:t1');
		const again = draftsToMove(false)!;
		at(forumDrafts, { title: '', body: here, category: '', files: [], uploaded: [] }, 'panel:t1');
		expect(takeDrafts(again)).toBe(true);
		expect(forumDrafts.all()[0].value.body).toBe(both);
	}
	// Two threads under different titles: neither title goes.
	forumDrafts.clear();
	at(forumDrafts, { title: 'Lamps', body: 'three', category: '', files: [], uploaded: [] }, 'panel:new');
	const lamps = draftsToMove(false)!;
	at(forumDrafts, { title: 'Shelves', body: 'one', category: '', files: [], uploaded: [] }, 'panel:new');
	expect(takeDrafts(lamps)).toBe(true);
	expect(forumDrafts.all()[0].value).toMatchObject({ title: 'Shelves', body: 'one\n\nLamps\n\nthree' });
	forumDrafts.clear();

	at(wikiDrafts, page({ showNewPage: true, newPageTitle: 'Theirs' }));
	const written = draftsToMove(false)!;
	at(wikiDrafts, page({ selectedPageId: 'p1' }));
	expect(takeDrafts(written)).toBe(true);
	expect(wikiDrafts.all()[0].value.newPageTitle).toBe('Theirs');
	at(wikiDrafts, page({ showNewPage: true, newPageTitle: 'Mine' }));
	expect(takeDrafts(written)).toBe(false);
	expect(wikiDrafts.all()[0].value.newPageTitle).toBe('Mine');
});

// It is asked for once more later, and must not arrive twice then.
test('when one of them has to stay, all of them do', () => {
	at(composerDrafts, message({ text: 'the plan' }));
	at(wikiDrafts, page({ showNewPage: true, newPageTitle: 'Theirs' }));
	const moved = draftsToMove(false)!;
	composerDrafts.clear();
	at(wikiDrafts, page({ showNewPage: true, newPageTitle: 'Mine' }));
	expect(takeDrafts(moved)).toBe(false);
	expect(composerDrafts.all()).toEqual([]);
});

test('between desktop windows the files stay behind and are counted; another account takes nothing', () => {
	at(composerDrafts, message({ text: 'the plan', files: [file] }));
	const moved = draftsToMove(true)!;
	expect(moved.filesLeft).toBe(1);
	expect(JSON.parse(JSON.stringify(moved)).drafts[0].draft).toEqual(message({ text: 'the plan' }));
	realm = 'somebody else';
	expect(takeDrafts(moved)).toBe(false);
	expect(composerDrafts.all()).toEqual([]);
});
