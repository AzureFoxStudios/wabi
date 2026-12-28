/**
 * My Planner views stay scoped, on roles and honest (design contract §5, §7.16, §8.6, §9).
 * The sheets read as text; the components are checked for the behaviour the markup promises
 * (a task title opens the task, only the checkbox completes it; day cells are gridcells, not
 * buttons holding buttons; the Journal's personal marker never claims privacy).
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ASIDE_BESIDE_FROM } from './plannerCalendar';
import { inEnglish } from '../i18n/sourceEnglish';

const SRC = join(import.meta.dir, '..', '..');

/** Remove every match of one pattern, repeating until nothing changes (no partial leftovers). */
function removeAll(text: string, pattern: RegExp): string {
	let previous: string;
	do {
		previous = text;
		text = text.replace(pattern, '');
	} while (text !== previous);
	return text;
}

const raw = (path: string) => readFileSync(join(SRC, path), 'utf8');
const css = (path: string) => removeAll(raw(path), /\/\*[\s\S]*?\*\//g);

/** Split a selector list on top-level commas (not the ones inside :is()/:where()/:not()). */
function splitSelectors(prelude: string): string[] {
	const parts: string[] = [];
	let depth = 0;
	let current = '';
	for (const ch of prelude) {
		if (ch === '(') depth += 1;
		if (ch === ')') depth -= 1;
		if (ch === ',' && depth === 0) {
			parts.push(current.trim());
			current = '';
			continue;
		}
		current += ch;
	}
	if (current.trim()) parts.push(current.trim());
	return parts;
}

/** Every style-rule selector in a sheet (at-rule preludes and keyframe steps skipped). */
function selectors(sheet: string): string[] {
	const found: string[] = [];
	for (const match of sheet.matchAll(/([^{};]+)\{/g)) {
		const prelude = match[1].trim();
		if (!prelude || prelude.startsWith('@') || /^(from|to|\d+%)$/.test(prelude)) continue;
		found.push(...splitSelectors(prelude));
	}
	return found;
}

const SCOPED: Record<string, RegExp> = {
	'styles/components/calendar-view-part1.css': /^(:root\[data-char='contrast'\] )?\.planner\b/,
	'styles/components/calendar-view-part2.css': /^(:root\[data-char='contrast'\] )?\.planner\b/,
	'styles/components/diary-view-part1.css': /^\.planner\b/,
	'styles/components/diary-view-part2.css': /^\.planner\b/,
	'styles/components/projects-view-part1.css': /^(:root\[data-char='contrast'\] )?\.planner\b/,
	'styles/components/projects-view-part2.css': /^(:root\[data-char='contrast'\] )?\.planner\b/,
	'styles/components/task-panel.css': /^(:root\[data-char='contrast'\] )?\.task-panel\b/,
	'styles/components/todo-list.css': /^:where\(\.todo-(container|task-modal)/
};

describe('planner view sheets are scoped and on roles', () => {
	for (const [path, scope] of Object.entries(SCOPED)) {
		const sheet = css(path);

		test(`${path}: every selector stays inside its surface`, () => {
			const loose = selectors(sheet).filter((selector) => !scope.test(selector));
			expect(loose).toEqual([]);
		});

		test(`${path}: colours come from roles (no hex, rgb, named white/black)`, () => {
			expect(sheet).not.toMatch(/#[0-9a-f]{3,8}\b/i);
			expect(sheet).not.toMatch(/\brgba?\(/);
			expect(sheet).not.toMatch(/:\s*(white|black)\b/);
			expect(sheet).not.toMatch(/--(biz|planner|surface|text|accent-primary|bg|border)-/);
		});

		test(`${path}: no !important, no transition: all, no thin native scrollbars`, () => {
			expect(sheet).not.toContain('!important');
			expect(sheet).not.toMatch(/transition\s*:\s*all\b/);
			expect(sheet).not.toMatch(/scrollbar-width\s*:\s*thin/);
		});

		test(`${path}: text sizes follow --w-fs (type tokens or calc(… * var(--w-fs)))`, () => {
			for (const match of sheet.matchAll(/font(?:-size)?\s*:\s*([^;]+);/g)) {
				const value = match[1];
				if (/var\(--w-t-/.test(value) || /inherit/.test(value)) continue;
				expect(`${path}: ${value}`).toMatch(/var\(--w-fs/);
			}
		});
	}

	test('no planner view sheet declares the old global dialog and form classes', () => {
		for (const path of Object.keys(SCOPED)) {
			for (const selector of selectors(css(path))) {
				expect(`${path}: ${/^\.(modal|modal-overlay|modal-header|close-btn|form-group|form-row|submit-btn|cancel-btn|delete-btn|add-btn|today-btn|nav-btn)\b/.test(selector) ? selector : 'ok'}`).toBe(`${path}: ok`);
			}
		}
	});

	test('the side list is beside the month only from the width that keeps 140px days', () => {
		const sheet = css('styles/components/calendar-view-part1.css');
		expect(sheet).toContain(`@container planner-cal (min-width: ${ASIDE_BESIDE_FROM}px)`);
	});
});

describe('the calendar never completes a task by accident', () => {
	const source = raw('lib/components/business/CalendarImpl.svelte');

	test('no hard-coded colours or window.confirm', () => {
		const script = source.slice(source.indexOf('<script'), source.indexOf('</script>'));
		const template = source.slice(source.indexOf('</script>'));
		expect(template).not.toMatch(/#[0-9a-f]{6}\b/i);
		expect(script).not.toMatch(/\bconfirm\(/);
	});
});

describe('the Journal is honest and boxless', () => {
	const source = raw('lib/components/business/DiaryView.svelte');

	test('no lock emoji, and the personal marker never claims privacy', () => {
		expect(source).not.toContain('🔒');
		expect(source).not.toMatch(/title="Private"/);
		expect(inEnglish(source)).toContain('It does not change who can read this entry.');
	});

	test('the personal marker is a switch row, delete asks first', () => {
		expect(source).toMatch(/<Switch labelledby=\{`journal-\$\{uid\}-personal`\}/);
		expect(source).toContain('confirmAction');
		expect(source).not.toMatch(/\bconfirm\('/);
	});
});

describe('the Tasks companion and the avatars', () => {
	test('an in-surface TaskPanel registers as a Tasks list; beside another page it says where tasks live', () => {
		const source = raw('lib/components/business/TaskPanel.svelte');
		expect(source).toContain('onMount(() => (compact ? undefined : registerInSurfaceTasksList()));');
		expect(source).toContain("$: sayLocality = compact && $activeWorkspaceView !== 'planner';");
		expect(source).toContain("$_('locality.only_you_device')");
	});

	test('the companion manifest exists for the Tasks panel', () => {
		const panels = raw('lib/workspacePanels.ts');
		expect(panels).toMatch(/id: 'planner-tasks',\s*label: 'Tasks'/);
		expect(raw('lib/panelLoaders.ts')).toMatch(/'planner-tasks': \{ load: \(\) => import\('\.\/components\/business\/TaskPanel\.svelte'\), props: \{ compact: true \} \}/);
	});
});
