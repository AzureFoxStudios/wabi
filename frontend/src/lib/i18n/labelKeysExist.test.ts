import { expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import en from './locales/en.json';
import es from './locales/es.json';
import th from './locales/th.json';

/**
 * A label key written in the app but missing from the locale files is shown to people raw
 * ("cch.kind_gallery"). This walks the source for every quoted name that starts with a section of
 * the locale files, however deep, and requires each one in every language.
 */
const SRC = join(import.meta.dir, '..', '..');
const LOCALES: Record<string, unknown> = { en, es, th };

/** Names of other things that happen to start like a section. */
const NOT_LABELS = new Set([
	'addon.translator_assist.settings', 'planner.activeView', // settings kept on the device
	'user.badges', 'user.highestRole', // fields
	'following.ts', 'notebook.json', 'settings.xml' // files
]);
/** Beginnings that the code puts the rest of the name behind. */
const BEGINNINGS = new Set(['mod.status_']);

function sourceFiles(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) return sourceFiles(path);
		// sourceEnglish.ts explains keys in its comments and has none of its own.
		return /\.(svelte|ts)$/.test(entry.name) && !/\.test\.ts$|^sourceEnglish\.ts$/.test(entry.name) ? [path] : [];
	});
}

const at = (locale: unknown, key: string): unknown =>
	key.split('.').reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], locale);

const used = new Map<string, string>();
const quoted = new RegExp(`(['"\`])((?:${Object.keys(en).join('|')})(?:\\.\\w+)+)\\1`, 'g');
for (const file of sourceFiles(SRC)) {
	for (const [, , key] of readFileSync(file, 'utf8').matchAll(quoted)) used.set(key, relative(SRC, file));
}

for (const [name, locale] of Object.entries(LOCALES)) {
	test(`every label used in the app has ${name} text`, () => {
		expect(used.size).toBeGreaterThan(8000);
		const missing = [...used].filter(([key]) => !NOT_LABELS.has(key) && !BEGINNINGS.has(key) && typeof at(locale, key) !== 'string');
		expect(missing).toEqual([]);
	});
}

test('the exceptions are still needed, and a beginning has labels behind it', () => {
	for (const key of [...NOT_LABELS, ...BEGINNINGS]) expect([key, used.has(key)]).toEqual([key, true]);
	for (const key of BEGINNINGS) {
		const cut = key.lastIndexOf('.');
		expect(Object.keys(at(en, key.slice(0, cut)) as object).some((leaf) => leaf.startsWith(key.slice(cut + 1)))).toBe(true);
	}
});
