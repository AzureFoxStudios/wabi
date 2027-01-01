import { expect, test } from 'bun:test';
import { forumBody } from './forumBody';
import { sentAsIs, type ForumDraft } from './forumDraftState';

const picture = new File(['1'], 'boat.png'), other = new File(['2'], 'oar.png');
const there = (name: string) => ({ url: `/uploads/${name}`, name, size: 1, mime: 'image/png' });
const draft = (change: Partial<ForumDraft> = {}): ForumDraft => ({ title: 'Boat', body: 'It leaks', category: 'bug', files: [picture], uploaded: [[picture, there('boat.png')], [other, there('oar.png')]],
	tried: { title: 'Boat', text: 'It leaks', category: 'bug', body: forumBody('It leaks', [there('boat.png')]), after: 0 }, ...change });

test('the same words, labels and pictures as went out', () => {
	expect(sentAsIs(draft())).toBe(true);
	expect(sentAsIs(draft({ body: 'It leaks ' }))).toBe(true);
	expect(sentAsIs(draft({ body: 'It sinks' }))).toBe(false);
	expect(sentAsIs(draft({ category: 'bug\nboats' }))).toBe(false);
	expect(sentAsIs(draft({ tried: null }))).toBe(false);
});
test('another picture, one more or none is something else', () => {
	expect(sentAsIs(draft({ files: [other] }))).toBe(false);
	expect(sentAsIs(draft({ files: [picture, other] }))).toBe(false);
	expect(sentAsIs(draft({ files: [] }))).toBe(false);
	expect(sentAsIs(draft({ uploaded: [] }))).toBe(false);
});
test('after a reload the pictures are only in what was sent', () => {
	const tried = { ...draft().tried!, lost: true };
	expect(sentAsIs(draft({ files: [], uploaded: [], tried }))).toBe(true);
	expect(sentAsIs(draft({ files: [other], tried }))).toBe(false);
	expect(sentAsIs(draft({ files: [], body: 'It sinks', tried }))).toBe(false);
});
