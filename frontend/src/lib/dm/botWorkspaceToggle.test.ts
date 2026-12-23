import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { botSwitchHeard, hasBotMember, readBotSwitch } from './botSwitch';
import type { User } from '../socket-types';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const locale = (name: string) => JSON.parse(read(`../i18n/locales/${name}.json`)).bot_workspace as Record<string, string>;
const person = (id: number, isBot: boolean) => ({ id: `user-${id}`, dbUserId: id, username: `n${id}`, isBot }) as User;

describe('may bots change things in this chat', () => {
	test('only a real true or false from the server counts', () => {
		expect(readBotSwitch({ allowed: true })).toBe(true);
		expect(readBotSwitch({ allowed: false })).toBe(false);
		for (const odd of [null, {}, { allowed: 'yes' }, { allowed: 1 }, { error: 'x' }]) expect(readBotSwitch(odd)).toBeNull();
	});

	test('a live change is taken for its own chat only', () => {
		expect(botSwitchHeard('group-1', { channelId: 'group-1', allowed: true })).toBe(true);
		expect(botSwitchHeard('group-1', { channelId: 'group-2', allowed: true })).toBeNull();
		expect(botSwitchHeard('group-1', null)).toBeNull();
	});

	test('a chat has the switch only with a bot in it', () => {
		const people = [person(1, false), person(2, true)];
		expect(hasBotMember(['user-1', 'user-2'], people)).toBe(true);
		expect(hasBotMember(['user-1', 'user-3'], people)).toBe(false);
		expect(hasBotMember([], people)).toBe(false);
	});

	test('group settings and a DM with a bot both offer it', () => {
		const group = read('../components/GroupSettingsPanel.svelte');
		expect(group).toMatch(/\{#if withBot\}[\s\S]{0,120}<BotWorkspaceSwitch/);
		const dm = read('../components/DmConversationView.svelte');
		expect(dm).toContain("$: withBot = !isGroup && hasBotMember(");
		expect(dm).toMatch(/withBot \? \[\{ id: 'bots'/);
		expect(dm).toMatch(/\{#if withBot\}[\s\S]{0,260}dm-bots-action/);
	});

	test('three languages, each in its own words', () => {
		const en = locale('en');
		for (const name of ['es', 'th']) {
			const other = locale(name);
			expect(Object.keys(other)).toEqual(Object.keys(en));
			for (const key of Object.keys(en)) expect(other[key]).not.toBe(en[key]);
		}
	});
});
