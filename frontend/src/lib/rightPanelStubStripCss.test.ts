import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const mainLayout = readFileSync(new URL('./components/MainLayout.svelte', import.meta.url), 'utf8');
const panelSvelte = readFileSync(new URL('./components/RightPanel.svelte', import.meta.url), 'utf8');
/** What the frame shares with a panel's floating window: its count and "Open in center stage". */
const panelStage = readFileSync(new URL('./panelStage.ts', import.meta.url), 'utf8');

type MarkupTag = { name: string; attrs: string; depth: number };
const VOID_ELEMENTS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);

/**
 * The element tags of a Svelte template from `from` on, with their depth below the element that
 * opens there (that element is depth 0, its children 1). Svelte blocks ({#if}) add no element, so
 * they are skipped; attribute expressions may contain '>' (arrow functions) and are skipped whole.
 */
function markupTags(source: string, from: number): MarkupTag[] {
	const found: MarkupTag[] = [];
	const open: string[] = [];
	let index = from;
	while (index < source.length) {
		const lt = source.indexOf('<', index);
		if (lt < 0) break;
		if (source.startsWith('<!--', lt)) {
			index = source.indexOf('-->', lt) + 3;
			continue;
		}
		const head = /^<(\/?)([A-Za-z][\w.:-]*)/.exec(source.slice(lt, lt + 120));
		if (!head) {
			index = lt + 1;
			continue;
		}
		let end = lt + head[0].length;
		let braces = 0;
		let quote: string | null = null;
		for (; end < source.length; end += 1) {
			const char = source[end];
			if (quote) {
				if (char === quote && source[end - 1] !== '\\') quote = null;
			} else if (char === '"' || char === "'" || char === '`') quote = char;
			else if (char === '{') braces += 1;
			else if (char === '}') braces -= 1;
			else if (char === '>' && braces === 0) break;
		}
		const [, closing, name] = head;
		const attrs = source.slice(lt + head[0].length, end);
		index = end + 1;
		if (closing) {
			expect(open.pop(), `unbalanced </${name}>`).toBe(name);
			if (open.length === 0) break;
			continue;
		}
		found.push({ name, attrs, depth: open.length });
		if (!attrs.trimEnd().endsWith('/') && !VOID_ELEMENTS.has(name)) open.push(name);
	}
	expect(open, 'the element never closes').toEqual([]);
	return found;
}

function classesOf(attrs: string): string[] {
	return (/(?:^|\s)class="([^"{]*)/.exec(attrs)?.[1] ?? '').split(/\s+/).filter(Boolean);
}

/** The classes a direct child adds to the DOM: an element's own, or a component's root element's. */
function childClasses(tag: MarkupTag): string[] {
	if (!/^[A-Z]/.test(tag.name)) return classesOf(tag.attrs);
	const component = readFileSync(new URL(`./components/${tag.name}.svelte`, import.meta.url), 'utf8');
	// The template after the scripts, without snippet definitions (they render only where used).
	// Removed until none is left, so a nested or re-formed block cannot survive one pass.
	let template = component.slice(component.lastIndexOf('</script>') + '</script>'.length);
	for (let previous = ''; previous !== template; ) {
		previous = template;
		template = template.replace(/\{#snippet[\s\S]*?\{\/snippet\}/g, '');
	}
	const first = template.search(/<(?!svelte:|style\b|!--)[A-Za-z]/);
	expect(first, `${tag.name} has no root element`).toBeGreaterThan(-1);
	return classesOf(markupTags(template, first)[0].attrs);
}

/** The direct children of the element whose opening tag starts with `openTag` in MainLayout. */
function directChildren(openTag: string): MarkupTag[] {
	const start = mainLayout.indexOf(openTag);
	expect(start, `missing ${openTag}`).toBeGreaterThan(-1);
	return markupTags(mainLayout, start).filter((tag) => tag.depth === 1);
}

function stylesheets(dir: URL): string[] {
	const root = fileURLToPath(dir);
	return (readdirSync(root, { recursive: true }) as string[])
		.filter((file) => file.endsWith('.css'))
		.map((file) => readFileSync(`${root}/${file}`, 'utf8'));
}

// Contract (2026 rail redesign): the rail is a slim, always-present column that reserves its own
// width; a pinned panel makes room beside center stage, a peeked one floats over it.
describe('right rail geometry', () => {
	test('every rule that targets a .chat-stack child with a child combinator still matches one', () => {
		const sheets = [...stylesheets(new URL('../styles/', import.meta.url)), ...stylesheets(new URL('./components/', import.meta.url))];
		// Each compound part runs to the next '.', ':' or '(', so a selector splits only one way.
		const targets = new Set(sheets.flatMap((sheet) => [...sheet.matchAll(/\.chat-stack(?:[:.][^\s,{>:.(]*(?:\([^)]*\))?)*\s*>\s*\.([\w-]+)/g)].map((match) => match[1])));
		const present = new Set(directChildren('<div class="chat-stack"').flatMap(childClasses));
		expect(present.has('stage-bar')).toBe(true);
		for (const target of targets) expect(present.has(target), `.chat-stack > .${target} no longer matches`).toBe(true);
	});
});

// Contract §7.21: one frame for every companion.
describe('companion panel frame (§7.21)', () => {
	// Regression (review round 1): "Open in center stage" removes this panel only. The DM route
	// asked MainLayout for nothing, so it closed every pin, a stowed one under the peek included.
	test('Open in center stage keeps the other pins: every route asks to keep the companion', () => {
		const open = panelSvelte.slice(panelSvelte.indexOf('function openInStage'), panelSvelte.indexOf('function toggleSection'));
		expect(open.length).toBeGreaterThan(0);
		expect(open).toContain('if (!sendPanelToStage(panel)) return;');
		const send = panelStage.slice(panelStage.indexOf('export function sendPanelToStage'));
		const navigations = [...send.matchAll(/view: '(dm|chat)'[^}]*\}/g)].map((match) => match[0]);
		expect(navigations.length).toBe(3);
		for (const detail of navigations) expect(detail).toContain('preserveRightPanel: true');
		expect(open).toContain('if (pinned) layoutStore.unpinOne(panel.id);');
		expect(open).toContain('if (!endPeek() && !pinned) dismissPeek();');
	});

	// Regression (review round 1): the Wiki/Forum action used the raw stored choice, so a deleted
	// channel kept "Open in center stage" and navigated to a dead id.
	test('Open in center stage uses the channel the companion shows, not the stored choice', () => {
		const stage = panelStage.slice(panelStage.indexOf('export const stageChannelFor'), panelStage.indexOf('export const canOpenInStage'));
		expect(panelStage.slice(panelStage.indexOf('export function sendPanelToStage'))).toContain('get(stageChannelFor)(panel)');
		expect(stage).toContain('panelChannelShown(panel.component, $panelChannelChoice, $panelChannelPicking, $channels, $currentChannel)');
		expect(stage).not.toMatch(/\$panelChannelChoice\.(wiki|forum)/);
	});
});
