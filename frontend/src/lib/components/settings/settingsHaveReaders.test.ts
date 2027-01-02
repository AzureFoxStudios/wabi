import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const src = new URL('../../../', import.meta.url).pathname;
const files = (readdirSync(src, { recursive: true }) as string[]).filter((file) => /\.(svelte|ts|css)$/.test(file) && !/\.test\.ts$/.test(file));
const source = (file: string) => readFileSync(join(src, file), 'utf8');
/** Everything that could do what a setting says: neither the page with the switch nor the file that keeps it. */
const elsewhere = (keeper: string) => files.filter((file) => file !== keeper && !file.startsWith('lib/components/settings/')).map(source).join('\n');

describe('a switch in Settings changes something', () => {
	test('each choice of the Add-ons page is read where it is meant to work', () => {
		const keeper = 'lib/displayEnhancements.ts';
		const rest = elsewhere(keeper);
		const choices = source(keeper).match(/export interface DisplayEnhancementSettings \{([\s\S]*?)\n\}/)![1].matchAll(/^\t(\w+): /gm);
		const unread = [...choices].map(([, name]) => name).filter((name) => !new RegExp(`\\b${name}\\b`).test(rest));
		// The first has had no row for long. The second shows its numbers in its own row, and nowhere else.
		expect(unread).toEqual(['readAllNotificationsButtonEnabled', 'emojiStatisticsEnabled']);
	});

	test('so is each mark that Chat, Accessibility and Appearance put on the page', () => {
		for (const keeper of ['lib/accessibility.ts', 'lib/animationPass.ts']) {
			const rest = elsewhere(keeper);
			const marks = new Set([...source(keeper).matchAll(/setAttribute\('(data-[\w-]+)'/g)].map(([, mark]) => mark));
			expect(marks.size).toBeGreaterThan(1);
			for (const mark of marks) {
				const inCode = mark.replace(/^data-/, '').replace(/-(\w)/g, (_, letter: string) => letter.toUpperCase());
				expect(rest.includes(`[${mark}`) || rest.includes(`'${mark}'`) || rest.includes(`dataset.${inCode}`), mark).toBe(true);
			}
		}
	});
});

test('"Name colors" is about the color everybody has: on the name, as a dot beside it, or not at all', () => {
	for (const file of ['lib/components/ProfileName.svelte', 'styles/components/forum.css']) {
		const look = source(file);
		expect(look, file).toMatch(/:root:is\(\[data-role-color-mode='dot'\], \[data-role-color-mode='off'\]\)/);
		expect(look, file).toMatch(/:root\[data-role-color-mode='dot'\]\)? [^{]*::before \{[^}]*background: var\(--ink/);
	}
	// What the server never sends cannot be what the choice is about.
	expect(source('lib/accessibility.ts')).not.toContain("roleColorMode === 'off'");
});

describe('motion polish', () => {
	const kit = source('styles/kit-overlays.css');
	const rule = (selector: string) => kit.slice(kit.indexOf(selector)).match(/\{([^}]*)\}/)![1];

	test('menus, pop-outs and dialogs follow it too, and come in as before until somebody changes it', () => {
		for (const [name, way] of [['w-enter', 4], ['w-enter-up', 8]]) {
			expect(kit).toMatch(new RegExp(`@keyframes ${name} \\{\\s*from \\{\\s*opacity: 0;\\s*translate: 0 calc\\(${way}px \\* var\\(--w-enter-slip, 1\\)\\);\\s*scale: var\\(--w-enter-size, 1\\);`));
		}
		// Nothing is set for what everybody starts with.
		expect(kit).not.toMatch(/data-animation-(pass='balanced'|preset='slip')/);
		expect(rule(":root:is([data-animation-pass='off']")).toContain('--w-enter-slip: 0');
		expect(rule(":root[data-animation-pass='full']")).toMatch(/--w-enter-slip: [2-9]/);
	});

	test('the time it takes counts for everything that comes in', () => {
		const comesIn = files.filter((file) => /\.(css|svelte)$/.test(file)).flatMap((file) => [...source(file).matchAll(/animation: (w-enter(?:-up)? [^;]*);/g)].map(([, how]) => `${file}: ${how}`));
		expect(comesIn.length).toBeGreaterThan(10);
		for (const one of comesIn) expect(one).toMatch(/var\(--w-in-[23]\)/);
		for (const step of [2, 3]) expect(source('styles/tokens.css')).toContain(`--w-in-${step}: calc(var(--w-dur-${step}) * var(--wabi-animation-multiplier, 1));`);
	});
});

test('without the send button, Enter still sends; a phone always has it', () => {
	expect(source('styles/surfaces/composer.css')).toMatch(/@media \(min-width: 769px\) \{\s*:root\[data-clickable-send='false'\] \.composer \.composer__send \{\s*display: none;/);
});
