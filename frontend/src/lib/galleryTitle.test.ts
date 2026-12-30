import { describe, expect, test } from 'bun:test';
import { guessGalleryMediaKind } from './galleryFilter';
import { fileNameOf, labelOf, nameForTitle, titleOf } from './galleryTitle';

const photo = { attachmentName: 'IMG_12.PNG', attachmentMime: 'image/png' };

describe('titles of works', () => {
	test('a picture gets exactly the title somebody wrote', () => {
		expect(titleOf(photo)).toBe('IMG_12');
		expect(nameForTitle(photo, '  The hill ')).toBe('The hill');
		expect(nameForTitle(photo, 'Vol. 2.5')).toBe('Vol. 2.5');
	});
	test('the same title again changes nothing', () => {
		expect(nameForTitle(photo, 'IMG_12')).toBe('IMG_12.PNG');
		const titled = { ...photo, attachmentName: 'The hill' };
		expect(nameForTitle(titled, titleOf(titled))).toBe('The hill');
	});
	test('whatever is only known by its name stays what it is', () => {
		for (const [name, mime] of [['robot.glb', null], ['notes.md', 'text/markdown'], ['scan.pdf', 'application/pdf'], ['old.tif', '']] as const) {
			const work = { attachmentName: name, attachmentMime: mime };
			const next = nameForTitle(work, 'My own');
			expect(next).toBe(`My own${name.slice(name.lastIndexOf('.'))}`);
			expect(guessGalleryMediaKind(mime, next)).toBe(guessGalleryMediaKind(mime, name));
			expect(titleOf({ ...work, attachmentName: next })).toBe('My own');
		}
	});
	test('an end that somebody types as well is there once', () => {
		const scan = { attachmentName: 'scan.pdf', attachmentMime: 'application/pdf' };
		expect(nameForTitle(scan, 'Final scan.pdf')).toBe('Final scan.pdf');
		expect(nameForTitle(scan, 'Final scan.PDF')).toBe('Final scan.PDF');
	});
	test('a picture called like another kind of file stays a picture', () => {
		const poster = { ...photo, attachmentName: 'Poster.pdf', attachmentUrl: '/uploads/3f2a.png', caption: 'by night' };
		expect(titleOf(poster)).toBe('Poster.pdf');
		expect(labelOf(poster)).toBe('Poster.pdf');
		expect(fileNameOf(poster)).toBe('Poster.pdf.png');
	});
	test('a downloaded work has the end its file needs', () => {
		const at = { ...photo, attachmentUrl: '/uploads/3f2a.png?lk=0' };
		expect(fileNameOf(at)).toBe('IMG_12.PNG');
		expect(fileNameOf({ ...at, attachmentName: 'The hill' })).toBe('The hill.png');
		expect(fileNameOf({ ...at, attachmentName: 'Study no.12' })).toBe('Study no.12.png');
		expect(fileNameOf({ ...at, attachmentName: 'The hill', attachmentUrl: '/uploads/3f2a' })).toBe('The hill');
		// An ending Wabi has no name for is not put on twice.
		expect(fileNameOf({ attachmentName: 'IMG_1.HEIC', attachmentMime: 'image/heic', attachmentUrl: '/uploads/3f2a.heic' })).toBe('IMG_1.HEIC');
	});
	test('a dot in a title is no file ending', () => {
		expect(titleOf({ attachmentName: 'Study no.12', attachmentMime: 'image/png' })).toBe('Study no.12');
	});
	test('a title is shown before the caption, a file name after it', () => {
		expect(labelOf({ ...photo, caption: 'by night' })).toBe('by night');
		expect(labelOf({ ...photo, caption: null })).toBe('IMG_12.PNG');
		expect(labelOf({ ...photo, attachmentName: 'The hill', caption: 'by night' })).toBe('The hill');
	});
});
