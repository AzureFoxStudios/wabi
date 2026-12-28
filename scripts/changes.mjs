#!/usr/bin/env node
// Wabi's change notes (changes/README.md says how to write one).
//
//   node scripts/changes.mjs check [--base origin/main]   every note can be read; a change to the app has one
//   node scripts/changes.mjs live 2026-12-28              the waiting notes go live: into a folder with that date
//   node scripts/changes.mjs print [folder] --for room    the text for the Wabi Updates room, with its pictures
//   node scripts/changes.mjs print [folder] --for github  the text for a GitHub release
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CHANGE_KINDS, NEXT, groupChangeNotes, isChangeNotePath, noteProblems, readChangeNote, releaseDay } from '../shared/changeNotes.ts';

const REPOSITORY = 'https://github.com/AzureFoxStudios/wabi';
const PICTURE_LIMIT = 400 * 1024;
const TITLES = { new: 'New', better: 'Better', fixed: 'Fixed' };

/** Files that people who use or run Wabi can notice. Tests, documents and CI are not among them. */
const APP = [/^frontend\/src\//, /^frontend\/static\//, /^core\/crates\/[^/]+\/src\//, /^core\/addons\/.+\/src\//, /^crates\/[^/]+\/src\//, /^src-tauri\/src\//, /^plugins\//, /^turn-server\//, /^docker-compose[^/]*\.yml$/, /^core\/crates\/wabi-server\/Dockerfile$/];
const NOT_APP = [/\.test\.[cm]?[jt]s$/, /(?:^|\/)tests?\//, /\.md$/];
export const isAppFile = (path) => APP.some((one) => one.test(path)) && !NOT_APP.some((one) => one.test(path));

/** A commit may say that there is nothing to tell, and why. */
const NOTHING = /^Nothing to tell: *(\S.*)$/im;

export function readNotes(root) {
	const top = join(root, 'changes');
	if (!existsSync(top)) return [];
	return readdirSync(top, { withFileTypes: true }).filter((entry) => entry.isDirectory()).flatMap((folder) =>
		readdirSync(join(top, folder.name)).map((name) => `changes/${folder.name}/${name}`).filter(isChangeNotePath)
			.map((path) => readChangeNote(path, readFileSync(join(root, path), 'utf8'))));
}

export function findProblems(root) {
	const problems = [];
	const top = join(root, 'changes');
	for (const note of readNotes(root)) {
		for (const problem of noteProblems(note)) problems.push(`${note.path}: ${problem}`);
		if (!note.picture) continue;
		const picture = join(top, note.release, note.picture);
		if (!existsSync(picture)) problems.push(`${note.path}: the picture ${note.picture} is not in the folder`);
		else if (statSync(picture).size > PICTURE_LIMIT) problems.push(`${note.path}: ${note.picture} is larger than ${PICTURE_LIMIT / 1024} KB`);
	}
	for (const entry of existsSync(top) ? readdirSync(top, { withFileTypes: true }) : []) {
		if (entry.isDirectory() && entry.name !== NEXT && !releaseDay(entry.name)) problems.push(`changes/${entry.name}: a folder is "${NEXT}" or a date like 2026-12-28`);
	}
	return problems;
}

/** Null when all is well, otherwise what to do. `changed` and `added` are paths since the base. */
export function missingNote({ changed, added, messages }) {
	const app = changed.filter(isAppFile);
	if (!app.length || added.some(isChangeNotePath) || NOTHING.test(messages)) return null;
	const shown = app.slice(0, 5).map((path) => `  ${path}`).join('\n');
	return `This changes the app and has no change note:\n${shown}${app.length > 5 ? `\n  and ${app.length - 5} more` : ''}\n\n` +
		`Add changes/${NEXT}/<name>.md (changes/README.md shows one), or say in a commit message why there is nothing to tell:\n` +
		'  Nothing to tell: only moves code';
}

export function goLive(root, day, commit) {
	if (!releaseDay(day)) throw new Error(`"${day}" is not a date like 2026-12-28`);
	const from = join(root, 'changes', NEXT), to = join(root, 'changes', day);
	const names = existsSync(from) ? readdirSync(from).filter((name) => !name.startsWith('.')) : [];
	if (!names.some((name) => isChangeNotePath(`changes/${NEXT}/${name}`))) throw new Error('No notes are waiting.');
	if (existsSync(to)) throw new Error(`changes/${day} is there already. A second update on one day is ${day}-2.`);
	const problems = findProblems(root);
	if (problems.length) throw new Error(problems.join('\n'));
	mkdirSync(to);
	for (const name of names) renameSync(join(from, name), join(to, name));
	writeFileSync(join(to, 'release.json'), `${JSON.stringify({ commit }, null, 2)}\n`);
	return names.length;
}

const oneLine = (text) => text.replace(/\n+(?=\s*[-*] )/g, '\n').replace(/\n\n+/g, '\n');
const bullet = (note, text) => `- **${note.area}**:${/^[-*] /.test(text) ? '\n' : ' '}${oneLine(text)}`.replace(/\n/g, '\n  ');

export function printRelease(release, place) {
	const day = releaseDay(release.id);
	const title = day ? day.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' }) : 'Not live yet';
	const lines = place === 'room' ? [`**What's new, ${title}**`] : [`## What's new, ${title}`];
	for (const kind of CHANGE_KINDS) {
		const notes = release.notes.filter((note) => note.kind === kind && note.text);
		if (!notes.length) continue;
		lines.push('', place === 'room' ? `**${TITLES[kind]}**` : `### ${TITLES[kind]}`);
		for (const note of notes) {
			const links = place === 'github' && note.prs.length ? ` (${note.prs.map((pr) => `[#${pr}](${REPOSITORY}/pull/${pr})`).join(', ')})` : '';
			lines.push(bullet(note, note.text) + links);
		}
	}
	// Members of one server do not run it, so the room does not get the part for hosts.
	const hosts = release.notes.filter((note) => note.hosts);
	if (place === 'github' && hosts.length) lines.push('', '### For hosts', ...hosts.map((note) => bullet(note, note.hosts)));
	return lines.join('\n');
}

function main() {
	const root = fileURLToPath(new URL('../', import.meta.url));
	const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim();
	const [command, ...rest] = process.argv.slice(2);
	const option = (name) => { const at = rest.indexOf(name); return at >= 0 ? rest[at + 1] : undefined; };
	const named = rest[0] && !rest[0].startsWith('--') ? rest[0] : undefined;
	if (command === 'check') {
		const problems = findProblems(root), base = option('--base');
		if (base) {
			// What this branch did, not what happened on the base meanwhile. Files not committed yet count too.
			const start = git('merge-base', base, 'HEAD');
			const list = (...args) => git('diff', '--name-only', '-z', ...args, start).split('\0').filter(Boolean);
			const loose = git('ls-files', '--others', '--exclude-standard', '-z').split('\0').filter(Boolean);
			const missing = missingNote({ changed: [...list(), ...loose], added: [...list('--diff-filter=AM'), ...loose], messages: git('log', '--format=%B', `${start}..HEAD`) });
			if (missing) problems.push(missing);
		}
		if (problems.length) { console.error(problems.join('\n')); return 1; }
		console.log(`${readNotes(root).length} change notes, all readable`);
		return 0;
	}
	if (command === 'live') {
		const count = goLive(root, named ?? '', git('rev-parse', 'HEAD'));
		console.log(`${count} files are in changes/${named} now. Commit that, then build.`);
		return 0;
	}
	if (command === 'print') {
		const releases = groupChangeNotes(readNotes(root));
		// Without a name: what went live last, or what waits when nothing did.
		const release = named ? releases.find((one) => one.id === named) : releases.find((one) => one.id !== NEXT) ?? releases[0];
		if (!release) throw new Error(named ? `There is no changes/${named}` : 'There are no change notes.');
		const place = option('--for') ?? 'github';
		if (!['room', 'github'].includes(place)) throw new Error('--for is "room" or "github"');
		console.log(printRelease(release, place));
		const pictures = release.notes.filter((note) => note.picture).map((note) => join('changes', release.id, note.picture));
		if (place === 'room' && pictures.length) console.error(`\nPictures to post with it:\n${pictures.join('\n')}`);
		return 0;
	}
	console.error(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1, 7).map((line) => line.replace(/^\/\/ ?/, '')).join('\n'));
	return 2;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	try { process.exitCode = main(); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
