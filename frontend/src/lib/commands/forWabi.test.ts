import { expect, test } from 'bun:test';
import { isForWabi } from './forWabi';

test('a line for Wabi goes out beside nothing: no GIF, no photo, no recording', () => {
	for (const line of ['/poll', '/poll Where do we eat?', '  /POLL Where?\nAnd when?', '/mute', '/map', '/dm mira']) expect(isForWabi(line, false), line).toBe(true);
	for (const words of ['', 'Where do we eat?', 'see /poll', '/polls are open', '/shrug', '/me waves', '/etc/hosts', '```poll\nWhere?\n- Here\n- There\n```']) expect(isForWabi(words, false), words).toBe(false);
});
