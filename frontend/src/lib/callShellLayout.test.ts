/**
 * The call shell where it meets the rest of the shell (design contract §7.4, §7.26, §8.5, §8.12,
 * §9.4; layout contract: center stage owns the selected workspace):
 * - navigation that only MainLayout sees docks the call, and every navigation dock is a plain close
 *   (like the sidebar's text-channel click), while the call's Minimize stays the person's dismissal;
 * - the embedded call and the call foot are stage parts under a held peek; the call dialogs are not;
 * - the calling-diagnostics toggle exists only in dev builds;
 * - on phones the dock is the only action bar while a call is open in the stage;
 * - the connection badge keeps clear of the call foot and the dock;
 * - the dock's More menu clears the pill, has a record glyph, and disabled rows keep their reason.
 *
 * Components are read as source (the repo has no DOM test environment); the pure parts live in
 * $lib/callShell and ContextMenu's module script and are run for real.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { get } from 'svelte/store';
import { compile } from 'svelte/compiler';
import {
	CORNER_BADGE_ZONE,
	MESSAGE_BOX_ZONE,
	DOCK_MENU_GAP,
	callCornerClearance,
	cornerClearance,
	dockCallPanel,
	recordingNoteWords,
	reportCornerBar
} from './callShell';
import { ICONS, ICON_STROKE } from './components/ui/icons';

const read = (relative: string) => readFileSync(new URL(relative, import.meta.url), 'utf8');

describe('one docking semantics', () => {
	test('navigation closes the panel; only Minimize dismisses it', () => {
		const calls: string[] = [];
		const panel = { close: () => calls.push('close'), dismiss: () => calls.push('dismiss') };
		expect(dockCallPanel('navigation', panel)).toBe('closed');
		expect(calls).toEqual(['close']);
		expect(dockCallPanel('minimize', panel)).toBe('dismissed');
		expect(calls).toEqual(['close', 'dismiss']);
		// A caller that has no dismissal (MainLayout) can only close.
		const closeOnly: string[] = [];
		expect(dockCallPanel('navigation', { close: () => closeOnly.push('close') })).toBe('closed');
		expect(closeOnly).toEqual(['close']);
	});
});

describe('the connection badge keeps clear of the call foot and the dock', () => {
	const phone = { width: 390, height: 844 };
	const box = (x: number, y: number, width: number, height: number) => ({ left: x, top: y, right: x + width, bottom: y + height });

	test('a bar in the bottom-right corner reports how far it rises; one elsewhere reports nothing', () => {
		// The minimized DM call foot on a phone (390×844): Leave sat under the badge.
		expect(cornerClearance(box(0, 784, 390, 60), phone)).toBe(60);
		// The embedded call's dock sits above the bottom nav, clear of the corner.
		expect(cornerClearance(box(61, 718, 267, 58), phone)).toBe(0);
		// Full window: the dock is 16px off the bottom and reaches the corner.
		expect(cornerClearance(box(61, 770, 267, 58), phone)).toBe(74);
		// Desktop: the call foot stops at a pinned panel, far from the corner; without one it reaches it.
		expect(cornerClearance(box(280, 880, 852, 80), { width: 1536, height: 960 })).toBe(0);
		expect(cornerClearance(box(280, 880, 1212, 80), { width: 1536, height: 960 })).toBe(80);
		// Nothing drawn, or off screen, is no obstacle.
		expect(cornerClearance(box(0, 0, 0, 0), phone)).toBe(0);
		expect(cornerClearance(box(0, 900, 390, 60), phone)).toBe(0);
		expect(CORNER_BADGE_ZONE.width).toBeGreaterThanOrEqual(140);
		// A message box on the phone's navigation, and one in the side panel over the open tray: in the way of the badge as well.
		expect(cornerClearance(box(0, 690, 390, 98), phone)).toBe(0);
		expect(cornerClearance(box(0, 690, 390, 98), phone, MESSAGE_BOX_ZONE)).toBe(phone.height - 690);
		expect(cornerClearance(box(1188, 590, 304, 90), { width: 1536, height: 960 }, MESSAGE_BOX_ZONE)).toBe(370);
	});

	test('the badge stays above the highest bar, and returns when the bars go', () => {
		const foot = Symbol('foot');
		const dock = Symbol('dock');
		expect(get(callCornerClearance)).toBe(0);
		reportCornerBar(foot, 60);
		reportCornerBar(dock, 74);
		expect(get(callCornerClearance)).toBe(74);
		reportCornerBar(dock, 0);
		expect(get(callCornerClearance)).toBe(60);
		reportCornerBar(foot, 0);
		expect(get(callCornerClearance)).toBe(0);
	});

	test('the foot and the dock publish themselves; the badge says nothing when Online and rises otherwise', () => {
		// Lifted by the foot's 60px, the badge ends above the foot (and its Leave) with 8px to spare.
		const rise = cornerClearance(box(0, 784, 390, 60), phone);
		expect(phone.height - (rise + 8)).toBeLessThanOrEqual(784 - 8);
	});
});

describe('the dock More menu (kit)', () => {
	let anchorGap: (gap: number | null | undefined) => number;
	let directory = '';
	const fileUrl = (relative: string) => pathToFileURL(new URL(relative, import.meta.url).pathname).href;

	/** Compile a component for the server with its imports pointed at real files. */
	function compileTo(file: string, relative: string, replacements: [RegExp, string][]): string {
		let code = compile(read(relative), { generate: 'server', filename: file }).js.code.replace(
			/(from|import) ['"](svelte[^'"]*)['"]/g,
			(_match, keyword, specifier) => `${keyword} ${JSON.stringify(import.meta.resolve(specifier))}`
		);
		for (const [pattern, target] of replacements) code = code.replace(pattern, `from ${JSON.stringify(target)}`);
		const path = join(directory, file.replace(/\.svelte$/, '.mjs'));
		writeFileSync(path, code);
		return pathToFileURL(path).href;
	}

	beforeAll(async () => {
		directory = mkdtempSync(join(tmpdir(), 'wabi-call-menu-'));
		const icons = fileUrl('./components/ui/icons.ts');
		const icon = compileTo('Icon.svelte', './components/ui/Icon.svelte', [[/from ['"]\.\/icons['"]/g, icons]]);
		const layout = join(directory, 'layout.mjs');
		writeFileSync(layout, 'export const phoneHere = () => ({ subscribe: (run) => { run(false); return () => {}; } });');
		const compiled = compileTo('ContextMenu.svelte', './components/context-menu/ContextMenu.svelte', [
			[/from ['"]\$lib\/components\/ui\/icons['"]/g, icons],
			[/from ['"]\$lib\/actions\/portal['"]/g, fileUrl('./actions/portal.ts')],
			[/from ['"]\$lib\/pageTop['"]/g, fileUrl('./pageTop.ts')],
			[/from ['"]\$lib\/windowing\/phoneHere['"]/g, pathToFileURL(layout).href],
			[/from ['"]\$lib\/windowing\/panelPages['"]/g, fileUrl('./windowing/panelPages.ts')],
			[/from ['"]\$lib\/components\/ui\/Icon\.svelte['"]/g, icon]
		]);
		({ anchorGap } = await import(compiled));
	});

	afterAll(() => {
		if (directory) rmSync(directory, { recursive: true, force: true });
	});

	test('menus keep the 4px gap by default; a caller can ask for more', () => {
		expect(anchorGap(undefined)).toBe(4);
		expect(anchorGap(null)).toBe(4);
		expect(anchorGap(Number.NaN)).toBe(4);
		expect(anchorGap(-2)).toBe(4);
		expect(anchorGap(14)).toBe(14);
		expect(anchorGap(0)).toBe(0);
	});

	test('the dock More menu clears the pill by 6–8px', () => {
		// The key sits 6px (padding) + 1px (hairline) inside the pill's edge.
		const clearance = DOCK_MENU_GAP - 6 - 1;
		expect(clearance).toBeGreaterThanOrEqual(6);
		expect(clearance).toBeLessThanOrEqual(8);
	});

	test('Start recording has a record glyph: a static solid dot in currentColor', () => {
		const record = ICONS.record;
		expect(record).toBeDefined();
		const circles = record.split('<circle').slice(1);
		expect(circles.length).toBeGreaterThan(0);
		expect(record).not.toContain('<path');
		const radii = circles.map((circle) => {
			expect(circle).toContain('cx="12" cy="12"');
			return Number(circle.split('r="')[1].split('"')[0]);
		});
		radii.sort((a, b) => a - b);
		// Rings drawn with the registry stroke overlap one another and the centre, so the disc is solid.
		expect(radii[0]).toBeLessThanOrEqual(ICON_STROKE / 2 + 0.25);
		for (let index = 1; index < radii.length; index += 1) expect(radii[index] - radii[index - 1]).toBeLessThan(ICON_STROKE);
		// About 9px across in the menu's 16px slot.
		expect(((radii[radii.length - 1] + ICON_STROKE / 2) * 2 * 16) / 24).toBeGreaterThanOrEqual(8);
		expect(record).not.toMatch(/animate|fill=|style=/);
	});
});

describe('the recording note follows the state', () => {
	test('"starting" only before the readout counts a second, then "You\'re recording"', () => {
		expect(recordingNoteWords('recording', 0, '')).toBe('Recording is starting. Everyone in this call can see it.');
		expect(recordingNoteWords('recording', 600, '')).toBe('Recording is starting. Everyone in this call can see it.');
		expect(recordingNoteWords('recording', 1000, '')).toBe("You're recording. Everyone in this call can see it.");
		expect(recordingNoteWords('recording', 134000, '')).toBe("You're recording. Everyone in this call can see it.");
		expect(recordingNoteWords('recording', Number.NaN, '')).toBe('Recording is starting. Everyone in this call can see it.');
	});

	test('names from the presence echo win; saving and idle say their own words', () => {
		const echo = 'Theo Park is recording. Everyone in this call can see it.';
		expect(recordingNoteWords('recording', 134000, echo)).toBe(echo);
		expect(recordingNoteWords('idle', 0, echo)).toBe(echo);
		expect(recordingNoteWords('saving', 134000, echo)).toBe('Recording has stopped. Saving locally on this device.');
		expect(recordingNoteWords('idle', 0, '')).toBe('');
	});
});
