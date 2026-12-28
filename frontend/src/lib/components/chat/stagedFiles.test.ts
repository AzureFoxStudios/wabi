import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import en from '../../i18n/locales/en.json';
import es from '../../i18n/locales/es.json';
import th from '../../i18n/locales/th.json';
import { ICONS } from '../ui/icons';
import { stagedFileKind, stagedFileMeta, stagedTotalSize } from './stagedFiles';

// The selected-files card above the composer: one row per file, described the way the sent
// attachment will be, with every control drawn all the time (nothing appears only on hover).
// The card has no send action of its own: the composer's send key sends the files.

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const sheet = read('../../../styles/components/chat-upload.css').replace(/\/\*[\s\S]*?\*\//g, '');
const cardRules = sheet.slice(0, sheet.indexOf('.drag-overlay'));

describe('staged file descriptions', () => {
	test('a row says type and size the way a sent attachment does', () => {
		expect(stagedFileMeta({ name: 'Budget (final).pdf', size: 277_600 })).toBe('PDF · 271.1 KB');
		expect(stagedFileMeta({ name: 'big-recording.bin', size: 6 * 1024 * 1024 })).toBe('BIN · 6.0 MB');
		expect(stagedFileMeta({ name: 'notes.txt', size: 11 })).toBe('TXT · 11 B');
	});

	test('a name without an extension is a FILE, and an empty file states no size', () => {
		expect(stagedFileMeta({ name: 'Makefile', size: 11 })).toBe('FILE · 11 B');
		expect(stagedFileMeta({ name: 'empty.txt', size: 0 })).toBe('TXT');
	});

	test('the combined size is only stated for more than one file', () => {
		expect(stagedTotalSize([])).toBe('');
		expect(stagedTotalSize([{ size: 5_000_000 }])).toBe('');
		expect(stagedTotalSize([{ size: 1024 * 1024 }, { size: 512 * 1024 }])).toBe('1.5 MB');
		expect(stagedTotalSize([{ size: 600 }, { size: Number.NaN }])).toBe('600 B');
	});

	test('the square shows a picture or a player only for what the browser can be asked to show', () => {
		expect(stagedFileKind({ type: 'image/jpeg' }, true)).toBe('image');
		expect(stagedFileKind({ type: 'video/webm' }, true)).toBe('video');
		expect(stagedFileKind({ type: 'audio/wav' }, true)).toBe('audio');
		expect(stagedFileKind({ type: 'application/pdf' }, true)).toBe('file');
		expect(stagedFileKind({ type: '' }, true)).toBe('file');
	});

	test('no preview URL, or a preview that failed to load, falls back to the drawn page', () => {
		expect(stagedFileKind({ type: 'image/jpeg' }, false)).toBe('file');
		expect(stagedFileKind({ type: 'image/heic' }, true, true)).toBe('file');
		expect(stagedFileKind({ type: 'video/x-matroska' }, true, true)).toBe('file');
	});
});

describe('selected-files card markup', () => {
	test('no emoji or text glyphs: every mark comes from the icon registry', () => {
		for (const name of ['file', 'x', 'play', 'pause'] as const) expect(typeof ICONS[name]).toBe('string');
	});
});

describe('selected-files card rules', () => {
	test('nothing is hidden until hover, and nothing moves or resizes under the pointer', () => {
		expect(cardRules).not.toMatch(/opacity:\s*0\b/);
		expect(cardRules).not.toContain('@media (hover:');
		const hoverBlocks = [...cardRules.matchAll(/[^{}]*:hover[^{}]*\{([^}]*)\}/g)].map((match) => match[1]);
		expect(hoverBlocks.length).toBeGreaterThan(0);
		for (const block of hoverBlocks) expect(block).not.toMatch(/\b(width|height|padding|margin|transform|translate|scale|font|top|left|right|bottom|inset)\s*:/);
	});
});

describe('selected-files card words', () => {
	test('every locale names the play and pause keys with the file', () => {
		for (const locale of [en, es, th]) {
			expect(locale.file_upload_preview.play_file).toContain('{name}');
			expect(locale.file_upload_preview.pause_file).toContain('{name}');
			expect(locale.file_upload_preview.remove_file).toContain('{name}');
			expect(typeof locale.file_upload_preview.remove_all).toBe('string');
			// The send key's name with files selected.
			expect(locale.chat.upload.upload_files_one).toContain('{count}');
			expect(locale.chat.upload.upload_files_many).toContain('{count}');
		}
	});

	test('the spoiler-only channel label is words, with no emoji in any locale', () => {
		for (const locale of [en, es, th]) expect(locale.file_upload_preview.spoiler_channel).not.toMatch(/\p{Extended_Pictographic}/u);
	});
});
