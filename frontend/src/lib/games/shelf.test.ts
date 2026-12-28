import { expect, test } from 'bun:test';
import { gameCover } from './cover';
import type { GameSelection } from './model';
import { gamesInCommon, onProfile } from './shelf';

const game = (key: string, title: string, more: Partial<GameSelection> = {}): GameSelection =>
	({ key, title, platform: '', tags: [], note: '', rotation: false, favorite: false, invitations: false, visibility: 'server', ...more });

test('games in common go by key, and by title when they were typed in by hand', () => {
	const theirs = [game('steam:10', 'Portal'), game('local:a', 'Hollow Knight: Silksong'), game('local:b', '!!!'), game('steam:20', 'Tetris')];
	const yours = [game('steam:10', 'portal (old)'), game('local:z', 'hollow knight silksong'), game('local:y', '???')];
	expect([...gamesInCommon(theirs, yours)]).toEqual(['steam:10', 'local:a']);
	expect(gamesInCommon(theirs, []).size).toBe(0);
});

test('games stand in the order their owner gave them, and a private one never shows', () => {
	const games = [game('a', 'a'), game('b', 'b', { visibility: 'private', favorite: true, invitations: true }), game('c', 'c', { favorite: true })];
	expect(onProfile(games).map(({ key }) => key)).toEqual(['a', 'c']);
});

test('a cover is the same for everybody and asks no other server for a picture', () => {
	expect(gameCover('steam:10')).toBe(gameCover('steam:10'));
	expect(new Set(Array.from({ length: 40 }, (_, i) => gameCover(`steam:${i}`))).size).toBeGreaterThan(36);
	for (let i = 0; i < 40; i++) expect(gameCover(`steam:${i}`)).not.toContain('url(');
});
