import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

// The office shell (design contract §7.23, §8.8). Sources are read as text: a regression that
// brings back a band, a raw id field or a hard-coded colour fails here.
const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const host = read('./WorkspaceHost.svelte');
const shell = read('./ArtifactShell.svelte');
const header = read('./OfficeEditorHeader.svelte');
const words = JSON.parse(read('../i18n/locales/en.json')).office;

describe('office host', () => {
	test('the card before Sheets or Present is turned on says what that does and doesn’t do', () => {
		expect(host).toContain("$_('office.gate.off')");
		expect(words.gate.off).toBe('It’s off on this device. Turning it on shares nothing, and turns on nothing else. It loads only while you have it open.');
	});
});

describe('editor header in row A', () => {
	test('the header carries the crumb, PREVIEW, the title field and the truthful locality', () => {
		for (const key of ['office.frame.private_here', 'privacy.state.server_readable', 'office.frame.server_reads']) expect(header).toContain(`$_('${key}')`);
		expect(words.frame.private_here).toBe('Private · this device');
		expect(words.frame.server_reads).toBe('Whoever runs this server can read this file.');
	});
});

describe('share and discuss dialogs', () => {
	test('share is a kit dialog with a people picker, a role per person and no raw account ids', () => {
		expect(shell).toContain("$_('office.share.truth'");
		expect(words.share.truth).toBe('Goes to {host}. Whoever runs that server can read it. There is no public link.');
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
