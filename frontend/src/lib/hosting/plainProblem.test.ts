import { expect, test } from 'bun:test';
import { KNOWN, PlainProblem, plainProblem } from './plainProblem';

const SOURCES = [
	'core/crates/wabi-server/src/api/auth.rs', 'core/crates/wabi-server/src/api/user.rs', 'core/crates/wabi-server/src/api/invites.rs',
	'core/crates/wabi-server/src/seen_files.rs', 'core/crates/wabi-server/src/address_block.rs', 'core/crates/wabi-server/src/error.rs',
	'frontend/src/lib/hostInvites.ts', 'core/addons/tailcat/backend/src/lib.rs'
];

test('every answer it knows is one that is really given', async () => {
	const files = await Promise.all(SOURCES.map((path) => Bun.file(new URL(`../../../../${path}`, import.meta.url)).text()));
	// The server puts the field in front: "{field} already taken".
	const said = ['Username', 'Handle'].map((field) => files.join('\n').replaceAll('{field}', field)).join('\n');
	for (const [part] of KNOWN) expect(said.includes(part), part).toBe(true);
});

test('a known answer becomes a sentence of the app, wherever it stands in the message', () => {
	expect(plainProblem('Username already taken (400 BadRequest)', 'join_page.problem_unknown')).toEqual({ text: 'join_page.problem_name_taken' });
	expect(plainProblem(new Error('The invitation is missing or invalid.'), 'join_page.problem_unknown')).toEqual({ text: 'join_page.problem_link' });
	expect(plainProblem(new PlainProblem('join_page.problem_not_ready'), 'join_page.problem_unknown')).toEqual({ text: 'join_page.problem_not_ready', detail: undefined });
});

test('an unknown answer never stands alone on the page, and is not lost either', () => {
	expect(plainProblem(new Error('Error: disk quota exceeded'), 'join_page.problem_unknown')).toEqual({ text: 'join_page.problem_unknown', detail: 'disk quota exceeded' });
	expect(plainProblem('', 'join_page.problem_unknown')).toEqual({ text: 'join_page.problem_unknown', detail: undefined });
});
