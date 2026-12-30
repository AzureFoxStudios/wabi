import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { groupChangeNotes, isChangeNotePath, noteProblems, noteTitle, readChangeNote, releaseDay } from '../../shared/changeNotes.ts';
import { findProblems, goLive, isAppFile, missingNote, missingPicture, printRelease, readNotes, roomPictures } from '../changes.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const NOTE = '---\nkind: fixed\narea: Appearance\npr: 464, #473\n---\nThe **old monitor** works again.\n\n## Hosts\nNothing to do.\n';

function project(files) {
	const folder = mkdtempSync(join(tmpdir(), 'wabi-changes-'));
	for (const [path, text] of Object.entries(files)) {
		mkdirSync(join(folder, path, '..'), { recursive: true });
		writeFileSync(join(folder, path), text);
	}
	return folder;
}

test('a note says what kind it is, where, for whom, and which pull requests', () => {
	const note = readChangeNote('changes/2026-12-28/crt.md', NOTE.replaceAll('\n', '\r\n'));
	assert.deepEqual([note.release, note.kind, note.area, note.text, note.hosts, note.prs], ['2026-12-28', 'fixed', 'Appearance', 'The **old monitor** works again.', 'Nothing to do.', [464, 473]]);
	assert.deepEqual(noteProblems(note), []);
	assert.equal(noteTitle(note), 'The old monitor works again.');
});

test('a file of another project without a head is still a note, and Wabi\'s check says what is missing', () => {
	const note = readChangeNote('changes/helmet.md', 'New helmet for the knight');
	assert.deepEqual([note.release, note.kind, note.text], ['next', null, 'New helmet for the knight']);
	assert.equal(noteProblems(note).length, 2);
	assert.equal(isChangeNotePath('changes/README.md'), false);
	assert.equal(isChangeNotePath('docs/changes/next/a.md'), false);
});

test('what waits comes first, then the newest update, also the second one of a day', () => {
	const at = (folder) => readChangeNote(`changes/${folder}/a.md`, NOTE);
	assert.deepEqual(groupChangeNotes(['2026-12-28', '2026-12-28-10', '2026-12-28-2', 'next', '2027-01-02'].map(at)).map((one) => one.id), ['next', '2027-01-02', '2026-12-28-10', '2026-12-28-2', '2026-12-28']);
	assert.equal(releaseDay('2026-02-31'), null);
	assert.equal(releaseDay('2026-12-28-2').getDate(), 28);
});

test('a change to the app needs a note or a reason; tests, documents and packages do not', () => {
	const app = ['frontend/src/lib/a.ts'];
	assert.match(missingNote({ changed: app, added: [], messages: 'Repair a' }), /no change note/);
	assert.equal(missingNote({ changed: app, added: ['changes/next/a.md'], messages: '' }), null);
	assert.equal(missingNote({ changed: app, added: [], messages: 'Move a\n\nNothing to tell: only moves code' }), null);
	assert.notEqual(missingNote({ changed: app, added: [], messages: 'Nothing to tell:' }), null);
	assert.deepEqual(['frontend/src/lib/a.test.ts', 'docs/a.md', 'Cargo.lock', 'core/crates/wabi-server/tests/a.rs', '.github/workflows/ci.yml'].filter(isAppFile), []);
	assert.equal(isAppFile('core/crates/wabidb/src/engine/mod.rs'), true);
});

test('a note about something people can see brings a picture or a reason', () => {
	const changed = ['frontend/src/lib/components/A.svelte', 'changes/next/crt.md'], bare = [readChangeNote('changes/next/crt.md', NOTE)];
	const shown = [...bare, readChangeNote('changes/next/b.md', NOTE.replace('pr:', 'picture: b.webp\npicture-text: B\npr:'))];
	assert.match(missingPicture({ changed, notes: bare, messages: 'Repair a' }), /A\.svelte[^]*picture crt\n/);
	assert.equal(missingPicture({ changed, notes: shown, messages: '' }), null);
	assert.equal(missingPicture({ changed, notes: bare, messages: 'Repair a\n\nNo picture: it looks the same' }), null);
	assert.notEqual(missingPicture({ changed, notes: bare, messages: 'No picture:' }), null);
	assert.equal(missingPicture({ changed, notes: [], messages: 'Nothing to tell: only moves code' }), null);
	// Notes of an update that is live, and those only for hosts, are left alone.
	assert.equal(missingPicture({ changed, notes: [readChangeNote('changes/2026-12-28/crt.md', NOTE)], messages: '' }), null);
	assert.equal(missingPicture({ changed, notes: [readChangeNote('changes/next/h.md', NOTE.replace('The **old monitor** works again.\n', ''))], messages: '' }), null);
	assert.match(missingNote({ changed, added: changed.slice(0, 1), messages: '' }), /No picture:/);
	assert.doesNotMatch(missingNote({ changed, added: changed.slice(0, 1), messages: 'No picture: it looks the same' }), /No picture:/);
	assert.doesNotMatch(missingNote({ changed, added: [], messages: '' }), /No picture:/); // it only went away
	assert.doesNotMatch(missingNote({ changed: ['frontend/src/lib/a.ts'], added: ['frontend/src/lib/a.ts'], messages: '' }), /No picture:/);
	assert.equal(missingPicture({ changed: ['core/crates/wabi-server/src/a.rs', 'frontend/src/lib/a.ts'], notes: bare, messages: '' }), null);
});

test('going live moves the notes and their pictures into the day and keeps the commit', () => {
	const folder = project({ 'changes/next/crt.md': NOTE.replace('pr:', 'picture: crt.webp\npicture-text: The chat behind glass\npr:'), 'changes/next/crt.webp': 'x' });
	try {
		assert.deepEqual(findProblems(folder), []);
		assert.throws(() => goLive(folder, 'tomorrow', 'c'), /not a date/);
		goLive(folder, '2026-12-28', 'abc', 'Glass');
		assert.equal(JSON.parse(readFileSync(join(folder, 'changes/2026-12-28/release.json'), 'utf8')).title, 'Glass');
		assert.deepEqual(readdirSync(join(folder, 'changes/2026-12-28')).sort(), ['crt.md', 'crt.webp', 'release.json']);
		assert.equal(JSON.parse(readFileSync(join(folder, 'changes/2026-12-28/release.json'), 'utf8')).commit, 'abc');
		assert.throws(() => goLive(folder, '2026-12-29', 'abc'), /No notes/);
		assert.equal(readNotes(folder)[0].release, '2026-12-28');
	} finally { rmSync(folder, { recursive: true }); }
});

test('a note without its picture is found', () => {
	const folder = project({ 'changes/next/a.md': NOTE.replace('pr:', 'picture: gone.webp\npr:') });
	try { assert.equal(findProblems(folder).length, 2); } finally { rmSync(folder, { recursive: true }); }
});

test('members of a room do not get the part for hosts, GitHub does', () => {
	const [release] = groupChangeNotes([readChangeNote('changes/2026-12-28/a.md', NOTE), readChangeNote('changes/2026-12-28/b.md', '---\nkind: fixed\narea: Server\n---\n## Hosts\nOnly hosts.')]);
	const room = printRelease(release, 'room'), github = printRelease(release, 'github');
	assert.match(room, /28 December 2026/);
	assert.doesNotMatch(room, /Nothing to do|Only hosts|464/);
	assert.match(github, /For hosts[\s\S]*Nothing to do[\s\S]*Only hosts/);
	assert.match(github, /pull\/473/);
});

test('the post for the room has the headlines on top, and every picture at its line', () => {
	const note = (name, head, text) => readChangeNote(`changes/2026-12-28/${name}.md`, `---\nkind: new\n${head}\n---\n${text}\n`);
	const [release] = groupChangeNotes([
		note('a', 'area: Profile\nheadline: Profile pages\npicture: a.webp\npicture-text: A page', 'Up to 12 blocks.'),
		note('b', 'area: Chat', 'Tables.'),
		note('c', 'area: Uploads\nheadline: It\'s in color now\npicture: b.png\npicture-text: A boat', 'While it uploads.')
	]);
	const printed = printRelease(release, 'room', 'Six new themes');
	assert.match(printed, /^# Six new themes\n\n28 December · 3 changes\n\n- \*\*Profile pages\*\*: Up to 12 blocks\.\n- \*\*It's in color now\*\*: While it uploads\.\n\n## New\n- \*\*Chat\*\*: Tables\.$/);
	assert.match(printRelease(release, 'github', 'Six new themes'), /^## Six new themes\n\n28 December\n\n### New\n[\s\S]*\*\*Profile\*\*: Profile pages\. Up to 12/);
	const pictures = roomPictures(release, ['a.md', 'a.webp', 'b.png', 'cover.jpg']);
	assert.deepEqual(pictures, [{ file: 'cover.jpg', as: 'cover.jpg' }, { file: 'a.webp', as: 'profile-pages.webp' }, { file: 'b.png', as: 'it-s-in-color-now.png' }]);
});

test('a headline is short plain words, and an update has four at most', () => {
	const headline = (words) => noteProblems(readChangeNote('changes/next/a.md', NOTE.replace('pr:', `headline: ${words}\npr:`)));
	assert.deepEqual(headline('Six new themes'), []);
	assert.equal(headline('**Six** new themes').length, 1);
	assert.equal(headline('x'.repeat(41)).length, 1);
	const notes = (folder) => Object.fromEntries(['a', 'b', 'c', 'd', 'e'].map((name) => [`changes/${folder}/${name}.md`, NOTE.replace('pr:', `headline: The ${name}\npr:`)]));
	for (const [where, problems] of [['2026-12-28', 1], ['next', 0]]) {
		const folder = project(notes(where));
		try { assert.equal(findProblems(folder).length, problems, where); } finally { rmSync(folder, { recursive: true }); }
	}
});

test('Wabi\'s own notes can be read, and the container build gets them', () => {
	assert.deepEqual(findProblems(root), []);
	assert.ok(readNotes(root).length > 20);
	for (const file of ['core/crates/wabi-server/Dockerfile', 'frontend/Dockerfile']) assert.match(readFileSync(join(root, file), 'utf8'), /^COPY changes \/changes$/m, file);
});

test('the command finds a missing note in a real branch, also before the commit', () => {
	const folder = project({ 'changes/next/a.md': NOTE, 'shared/changeNotes.ts': readFileSync(join(root, 'shared/changeNotes.ts')), 'scripts/changes.mjs': readFileSync(join(root, 'scripts/changes.mjs')) });
	const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd: folder, encoding: 'utf8', stdio: 'pipe' });
	const check = () => { try { return execFileSync('node', ['scripts/changes.mjs', 'check', '--base', 'main'], { cwd: folder, encoding: 'utf8', stdio: 'pipe' }); } catch (error) { return error.stderr; } };
	try {
		git('init', '-q', '-b', 'main'); git('add', '-A'); git('commit', '-q', '-m', 'start'); git('checkout', '-q', '-b', 'work');
		assert.match(check(), /all readable/);
		mkdirSync(join(folder, 'frontend/src'), { recursive: true });
		writeFileSync(join(folder, 'frontend/src/new.ts'), 'x');
		assert.match(check(), /no change note/);
		git('add', '-A'); git('commit', '-q', '-m', 'Add new');
		assert.match(check(), /no change note/);
		git('commit', '-q', '--allow-empty', '-m', 'Why\n\nNothing to tell: nobody can reach it yet');
		assert.match(check(), /all readable/);
	} finally { rmSync(folder, { recursive: true }); }
	assert.equal(existsSync(folder), false);
});
