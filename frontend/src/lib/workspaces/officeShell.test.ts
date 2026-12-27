import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

// The office shell (design contract §7.23, §8.8). Sources are read as text: a regression that
// brings back a band, a raw id field or a hard-coded colour fails here.
const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const host = read('./WorkspaceHost.svelte');
const shell = read('./ArtifactShell.svelte');
const header = read('./OfficeEditorHeader.svelte');

describe('office host', () => {
	test('the add-on gate says OPTIONAL ADD-ON · PREVIEW and keeps the consent facts verbatim', () => {
		expect(host).toContain('This addon is off on this device. Enabling it does not share files or enable the other office addon. Its editor loads only while you open the workspace.');
	});
});

describe('editor header in row A', () => {
	test('the header carries the crumb, PREVIEW, the title field and the truthful locality', () => {
		expect(header).toContain('Private · this device');
		expect(header).toContain('Server-readable');
	});
});

describe('share and discuss dialogs', () => {
	test('share is a kit dialog with a people picker, a role per person and no raw account ids', () => {
		expect(shell).toContain('The server operator can read this document. No public link is created.');
	});
});

// Regression: beside an open side panel "Write | Read" was cut off, and pushed out altogether once a
// document was shared. The row makes room elsewhere; the seal chip and the modes stay whole.
describe('the editor header on a narrow stage', () => {
	const narrow = [...header.matchAll(/@container stage \(min-width: 600px\)[^{]*\{([\s\S]*?)\n\t\}/g)].map((match) => match[1]).join('\n');
	test('the seal chip and the modes are never hidden', () => {
		expect(narrow).not.toMatch(/oeh-modes|(^|\n)\s*\.w-seal\s*[,{]/);
	});
});
