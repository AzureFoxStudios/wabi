import { expect, test } from 'bun:test';
import { readBotCommands } from '$lib/botCommands';
import { isForWabi } from './forWabi';

test('a line for Wabi goes out beside nothing: no GIF, no photo, no recording', () => {
	for (const line of ['/poll', '/poll Where do we eat?', '  /POLL Where?\nAnd when?', '/mute', '/map', '/dm mira']) expect(isForWabi(line, false), line).toBe(true);
	for (const words of ['', 'Where do we eat?', 'see /poll', '/polls are open', '/shrug', '/me waves', '/etc/hosts', '```poll\nWhere?\n- Here\n- There\n```']) expect(isForWabi(words, false), words).toBe(false);
});

const listed = (name: string, botName: string, typed = `/${name}`) => ({ name, description: '', botUserId: 7, botName, picture: null, typed });

test("a bot's command is a message, and /poll stays Wabi's whatever a bot is or calls its own", () => {
	const bots = readBotCommands({ commands: [listed('roll', 'dice'), listed('serch', 'dice'), listed('poll', 'poll'), listed('poll', 'Poll', '/poll@Poll')] });
	for (const line of ['/roll 2d6', '/roll@dice', '/Serch cats', 'hello @poll', '@poll Where?']) expect(isForWabi(line, false, bots), line).toBe(false);
	for (const line of ['/poll', '/poll Where do we eat?', ' /POLL Where?', '/mute', '/dm mira']) expect(isForWabi(line, false, bots), line).toBe(true);
	expect(isForWabi('/serch cats', false), 'without that bot it is a slip for one of Wabi').toBe(true);
});
