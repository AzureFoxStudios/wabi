/** The post that `scripts/changes.mjs print --for room` writes is one the card and the Reader can read. */
import { expect, test } from 'bun:test';
import { join } from 'node:path';
import { groupChangeNotes, readChangeNote } from '../../../../shared/changeNotes';
import { placePictures, readPost } from './postParts';
import { printRelease, readNotes, roomPictures } from '../../../../scripts/changes.mjs';

const root = join(import.meta.dir, '../../../..');

test('every update so far: a title, sections, and each headline with its picture', () => {
	const releases = groupChangeNotes(readNotes(root));
	expect(releases.length).toBeGreaterThan(3);
	for (const release of releases) {
		const post = readPost(printRelease(release, 'room'));
		expect(post.title).toMatch(/^What's new, /);
		const entries = [...post.lead, ...post.sections.flatMap((section) => section.blocks)].flatMap((block) => (block.kind === 'entries' ? block.entries : []));
		expect(entries).toHaveLength(release.notes.filter((note) => note.text).length);
		const pictures = roomPictures(release, []).map(({ as }: { as: string }) => ({ name: as }));
		const placed = placePictures(post, pictures);
		expect(placed.of.size).toBe(pictures.length);
	}
});

test('names with other signs in them, and a cover', () => {
	const [release] = groupChangeNotes([readChangeNote('changes/2026-12-28/a.md', "---\nkind: new\narea: Uploads\nheadline: It's in color now\npicture: a.png\npicture-text: A boat\n---\nWhile it uploads.")]);
	const placed = placePictures(readPost(printRelease(release, 'room', 'Color')), roomPictures(release, ['cover.webp']).map(({ as }: { as: string }) => ({ name: as })));
	expect(placed.cover?.name).toBe('cover.webp');
	expect([...placed.of.keys()].map((entry) => entry.label)).toEqual(["It's in color now"]);
	expect(placed.rest).toEqual([]);
});
