import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Source contract for the Calls surfaces (design contract §7.26, §8.1 item 7, §8.5, §9.4–9.5;
 * critique voice#3–#17, beta-sweep#4/#5/#7/#18). The components are store-heavy, so these
 * guards read the sources: member UI must not regain developer instruments, the raw transport
 * and lifecycle enums, the six-button footer or off-role colors.
 */

const here = import.meta.dir;
const read = (...parts: string[]) => readFileSync(join(here, ...parts), 'utf8');

const voiceView = read('VoiceView.svelte');
const liveStrip = read('VoiceLiveStrip.svelte');
const skin = read('..', '..', 'styles', 'surfaces', 'calls.css');
const legacySheet = read('..', '..', 'styles', 'components', 'voice-view.css');

describe('Calls workspace (VoiceView)', () => {
	test('the route hint describes the connection, never confidentiality', () => {
		expect(voiceView).not.toContain('the audio goes between devices');
		expect(voiceView).not.toMatch(/calls-conn__hint">[^<]*(private|encrypt|confidential)/i);
		expect(voiceView).toContain("Voice channels always go through this server, so a moderator's mute, deafen and listen-only apply.");
	});
});

describe('Calls styling is on roles', () => {
	const hex = /#[0-9a-fA-F]{3,8}\b/;
	const legacyTokens = /var\(--(surface|text|accent-primary|border)-/;

	test('calls.css, the retired voice-view.css and the live strip hold no raw colors', () => {
		for (const source of [skin, legacySheet, liveStrip]) {
			expect(source).not.toMatch(hex);
			expect(source).not.toMatch(/rgba?\(/);
			expect(source).not.toMatch(legacyTokens);
		}
	});
});
