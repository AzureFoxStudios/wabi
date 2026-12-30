import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

// Markup and style contracts for the People, DMs and Notes companions and the Scratchpad tray
// (design contract §7.11, §7.21, §8.4, §9.3, §10). Each guards a regression found in review.
const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const tray = read('./QuickResourcesPanel.svelte');
const conversation = read('./TrayConversation.svelte');

describe('Scratchpad tray', () => {
	test('the conversation view states who can read it and pauses sending like the DM composer', () => {
		expect(conversation).toContain('<PrivacyBadge variant="colophon"');
		expect(conversation).toContain('{#if canSend}');
		expect(conversation).toContain('!dmSendGate(policy)');
	});

	test('every conversation gets a field of its own', () => {
		expect(tray).toMatch(/\{#key microDmChannelId\}[^]*<TrayConversation channelId=\{microDmChannelId\}/);
	});
});
