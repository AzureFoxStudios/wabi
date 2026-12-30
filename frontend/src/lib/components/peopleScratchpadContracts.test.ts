import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

// Markup and style contracts for the People, DMs and Notes companions and the Scratchpad tray
// (design contract §7.11, §7.21, §8.4, §9.3, §10). Each guards a regression found in review.
const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const tray = read('./QuickResourcesPanel.svelte');

describe('Scratchpad tray', () => {
	test('the conversation view states who can read it and pauses sending like the DM composer', () => {
		expect(tray).toContain('<PrivacyBadge variant="colophon"');
		expect(tray).toContain('{#if dmCanSend}');
		expect(tray).toContain('!dmPolicy.pendingDefault && !dmPolicy.needsRekey');
	});

	test('the chat in it prints messages by the rule for few words, never their raw text', () => {
		expect(tray.includes('$inFewWords(msg, microDmChannelId')).toBe(true);
		expect(tray.includes('{msg.text}')).toBe(false);
	});

	test('Enter that only takes a character from an input method does not send', () => {
		const handler = tray.slice(tray.indexOf('function handleDmKeydown'), tray.indexOf('function openFullNotes'));
		expect(handler).toMatch(/\{\s*if \(event\.isComposing \|\| event\.keyCode === 229\) return;/);
	});

	test('its words follow the language: none is read once, at the start', () => {
		expect(tray.match(/\n\tconst \w+ = [^\n]*\$_\([^\n]*/g)).toBeNull();
	});
});
