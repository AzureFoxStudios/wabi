import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

test('a role card says which rooms the role opens, above the rooms, and only when there are any', () => {
	const board = read('./ReceptionBoard.svelte');
	const card = board.slice(board.indexOf('<div class="role-card">'), board.indexOf("$_('rb.refresh_guide')"));
	const line = card.indexOf("{#if guidedRooms.some(room => opensWith(room).includes(role.id))}<p class=\"reception-hint\">{$_('rb.role_opens')}</p>{/if}");
	expect(line).toBeGreaterThan(0);
	expect(line).toBeLessThan(card.indexOf('{#each guidedRooms.filter(room => opensWith(room).includes(role.id))'));
	expect(board.match(/rb\.role_opens/g)).toHaveLength(1);
});

test('the line is there in every language', () => {
	const [en, es, th] = ['en', 'es', 'th'].map((name) => JSON.parse(read(`../i18n/locales/${name}.json`)).rb.role_opens);
	expect(en).toBe('Opens these rooms:');
	expect(es && th).toBeTruthy();
	expect(es).not.toBe(en);
	expect(th).not.toBe(en);
});
