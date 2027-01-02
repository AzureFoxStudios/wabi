import { expect, test } from 'bun:test';
import { isForABot, matchingBotCommands, readBotCommands } from './botCommands';
import { readRoomLine } from './commands/roomCommands';

const row = (over: Record<string, unknown> = {}) => ({ name: 'roll', description: 'rolls dice', botUserId: 7, botName: 'dice', picture: '/uploads/d.png', typed: '/roll', ...over });
const two = readBotCommands({ commands: [row({ typed: '/roll@dice' }), row({ typed: '/roll@LuckyDog', botUserId: 9, botName: 'Lucky Dog', picture: null })] });

test('what the server lists is read row by row, and nonsense is left out', () => {
	expect(readBotCommands({ commands: [row(), row({ typed: 5 }), null, 'x', row({ name: 'flip', typed: '/flip', picture: '' })] }).map(({ typed, picture }) => [typed, picture])).toEqual([['/roll', '/uploads/d.png'], ['/flip', null]]);
	for (const body of [null, {}, { commands: 'no' }, '<!doctype html>']) expect(readBotCommands(body)).toEqual([]);
});

test('a few letters find a command, and the name behind the @ finds the bot', () => {
	const found = (before: string) => matchingBotCommands(before, two).map(({ typed }) => typed);
	expect([found('/'), found('/RO'), found('/roll@lu'), found('/roll@x'), found('/poll')]).toEqual([['/roll@dice', '/roll@LuckyDog'], ['/roll@dice', '/roll@LuckyDog'], ['/roll@LuckyDog'], [], []]);
});

test('a line for a bot is a message, also where it looks like a slip for a command of Wabi', () => {
	const close = readBotCommands({ commands: [row({ name: 'serch', typed: '/serch' })] });
	expect(readRoomLine('/serch cats')).toMatchObject({ kind: 'ask', about: 'near' });
	expect(isForABot('/serch cats', close)).toBe(true);
	for (const line of ['/roll 2d6', '/Roll', '/roll@dice 2d6', ' /roll\n2d6']) expect(isForABot(line, two)).toBe(true);
	for (const line of ['/rolls 2d6', 'roll 2d6', 'say /roll', '/roll/2', '/map']) expect(isForABot(line, two)).toBe(false);
	expect(isForABot('/roll 2d6', [])).toBe(false);
});
