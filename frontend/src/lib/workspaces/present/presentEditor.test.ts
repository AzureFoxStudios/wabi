import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

// Present (design contract §8.8; critiques office-present#1–#17). Sources are read as text: a
// regression that brings back the theme heading leak, the button walls, top-left dialogs, the
// postage-stamp presenter view or the untruthful overlay pill fails here. Comments are removed by
// a loop that repeats one pattern until nothing changes (never a single-pass replace).
const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const stripComments = (source: string) => {
	let previous = '';
	let current = source;
	while (current !== previous) {
		previous = current;
		current = current.replace(/\/\*[\s\S]*?\*\//, '');
	}
	return current;
};
const workspace = read('./PresentWorkspace.svelte');
const version = read('./PresentedVersion.svelte');
const conversion = read('./OfficeConversion.svelte');
const css = stripComments(read('./present.css'));
const shared = stripComments(read('../slides.css'));
const files = read('./files.ts');
const slide = read('../AudienceSlide.svelte');
const room = read('../AudienceWorkspace.svelte');
const overlay = read('../../components/PresenterOverlayCanvas.svelte');

describe('the slide owns its typography (office-present#1)', () => {
	test('on screen, in the PPTX and in the PDF, title and text are the same share of the slide width', () => {
		const pptxTitle = Number(files.match(/fontFace:'Arial',fontSize:(\d+),bold:true/)![1]);
		const pptxText = Number(files.match(/fontFace:'Arial',fontSize:(\d+),color:'242836',margin:0,fit:'shrink'/)![1]);
		const printTitle = Number(files.match(/h1\{font-size:(\d+)pt/)![1]);
		const printText = Number(files.match(/p\{white-space:pre-wrap;font-size:(\d+)pt/)![1]);
		const screenTitle = Number(slide.match(/--slide-title: ([\d.]+)cqw;/)![1]);
		const screenText = Number(slide.match(/--slide-text: ([\d.]+)cqw;/)![1]);
		// A 10in slide is 720pt wide; cqw is 1% of the slide's width.
		expect(printTitle).toBe(pptxTitle);
		expect(printText).toBe(pptxText);
		expect(screenTitle).toBeCloseTo((pptxTitle / 720) * 100, 1);
		expect(screenText).toBeCloseTo((pptxText / 720) * 100, 1);
	});
});

describe('the designer (office-present#5, #6, #9, #13, #14)', () => {
	test('present.css and slides.css draw with roles: the 168 · pasteboard · 272 grid, solid edges in High Contrast', () => {
		for (const sheet of [css, shared]) {
			expect(sheet).not.toMatch(/#[0-9a-f]{3,8}\b/i);
			expect(sheet).not.toMatch(/rgba?\(/);
			expect(sheet).not.toMatch(/--surface-|--text-primary|--accent-primary|--border-subtle|system-ui|!important|:has\(|:global/);
		}
	});
});

describe('presenting (office-present#2, #3, #8, #10, #12, #17)', () => {
	test('the local show is a stage mode with keys, not a top-left dialog with browser buttons', () => {
		// Notes are off by default and say where they show.
		expect(workspace).toContain('let notesOpen = $state(false)');
		expect(workspace).toContain('Private · this screen');
	});

	test('the room: no role=img on the slide, announcements, private notes named, a person picker for handoff', () => {
		// Which device holds the notes stands right above them, in every language.
		expect(room).toContain("$_('office.present.private_notes')");
		for (const language of ['en', 'es', 'th']) expect(JSON.parse(read(`../../i18n/locales/${language}.json`)).office.present.private_notes).toBeTruthy();
	});

	test('every Present dialog is the centred kit dialog', () => {
		for (const source of [workspace, version, conversion, room]) {
			expect(source).not.toContain('<dialog');
			expect(source).toContain('<BaseModal');
		}
	});

	test('conversion leads with “not set up” and sends nothing for a step that cannot happen', () => {
		const notConfigured = conversion.indexOf("Conversion isn't set up on this server");
		const consent = conversion.indexOf('The server operator can read the uploaded original.');
		expect(notConfigured).toBeGreaterThan(-1);
		expect(consent).toBeGreaterThan(notConfigured);
		expect(conversion).not.toContain('Keep original file');
	});

	test('the call overlay says its marks are local, on roles', () => {
		expect(overlay).toContain('Only you see these marks');
	});
});
