#!/usr/bin/env node
// Wabi's change notes (changes/README.md says how to write one).
//
//   node scripts/changes.mjs picture crt-slider           takes the picture for that note, by the steps beside it
//   node scripts/changes.mjs tour                         every main screen on one page, on a computer and on a phone
//   node scripts/changes.mjs check [--base origin/main]   every note can be read; a change to the app has one,
//                                                         and a picture when people can see it
//   node scripts/changes.mjs live 2026-12-28              the waiting notes go live: into a folder with that date
//                                 [--title "Six new themes"]  what the post about them is called
//   node scripts/changes.mjs print [folder] --for room    the post for the Wabi Updates room, with its pictures
//   node scripts/changes.mjs print [folder] --for github  the text for a GitHub release
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CHANGE_KINDS, NEXT, groupChangeNotes, isChangeNotePath, noteProblems, readChangeNote, releaseDay } from '../shared/changeNotes.ts';

const REPOSITORY = 'https://github.com/AzureFoxStudios/wabi';
export const PICTURE_LIMIT = 400 * 1024;
const HEADLINE_LIMIT = 4;
const COVER = /^cover\.(?:webp|png|jpg)$/;
const TITLES = { new: 'New', better: 'Better', fixed: 'Fixed' };

/** Files that people who use or run Wabi can notice. Tests, documents and CI are not among them. */
const APP = [/^frontend\/src\//, /^frontend\/static\//, /^core\/crates\/[^/]+\/src\//, /^core\/addons\/.+\/src\//, /^crates\/[^/]+\/src\//, /^src-tauri\/src\//, /^plugins\//, /^turn-server\//, /^docker-compose[^/]*\.yml$/, /^core\/crates\/wabi-server\/Dockerfile$/];
const NOT_APP = [/\.test\.[cm]?[jt]s$/, /(?:^|\/)tests?\//, /\.md$/];
export const isAppFile = (path) => APP.some((one) => one.test(path)) && !NOT_APP.some((one) => one.test(path));

/** Files that say how the app looks. */
export const isLookFile = (path) => /^frontend\/src\/.+\.(?:svelte|css)$/.test(path);

/** A commit may say that there is nothing to tell, or nothing to see, and why. */
const NOTHING = /^Nothing to tell: *(\S.*)$/im;
const NO_PICTURE = /^No picture: *(\S.*)$/im;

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
		if (!entry.isDirectory()) continue;
		const cover = readdirSync(join(top, entry.name)).find((name) => COVER.test(name));
		if (cover && statSync(join(top, entry.name, cover)).size > PICTURE_LIMIT) problems.push(`changes/${entry.name}/${cover} is larger than ${PICTURE_LIMIT / 1024} KB`);
		const headlines = readNotes(root).filter((note) => note.release === entry.name && note.headline).length;
		if (entry.name !== NEXT && headlines > HEADLINE_LIMIT) problems.push(`changes/${entry.name}: ${headlines} headlines; ${HEADLINE_LIMIT} is the most, or none of them stands out`);
		if (entry.name !== NEXT && !releaseDay(entry.name)) problems.push(`changes/${entry.name}: a folder is "${NEXT}" or a date like 2026-12-28`);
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
		'  Nothing to tell: only moves code' +
		(added.some(isLookFile) && !NO_PICTURE.test(messages) ? `\n\nIt also changes how the app looks, so the note brings a picture: node scripts/changes.mjs picture <name>. Or a commit message says "No picture: <why>".` : '');
}

/** The notes of this change that wait for the next update and have no picture. A note only for hosts needs none. */
export const bareNotes = (notes) => notes.filter((note) => note.release === NEXT && note.text && !note.picture);

/** The same for the picture. `notes` are the notes this change wrote. One picture is enough for all of them. */
export function missingPicture({ changed, notes, messages }) {
	const looks = changed.filter(isLookFile), bare = bareNotes(notes);
	if (!looks.length || !bare.length || notes.some((note) => note.release === NEXT && note.picture) || NO_PICTURE.test(messages)) return null;
	const names = bare.map((note) => note.path.split('/').pop().replace(/\.md$/, ''));
	return `This changes how the app looks, and its change note has no picture:\n${looks.slice(0, 5).map((path) => `  ${path}`).join('\n')}${looks.length > 5 ? `\n  and ${looks.length - 5} more` : ''}\n\n` +
		`Take one and put the two lines it prints into the note (changes/README.md, "Its picture"):\n  node scripts/changes.mjs picture ${names.length > 1 ? `<${names.join(' or ')}>` : names[0]}\n` +
		'Or say in a commit message why there is none. With nothing left to commit, git commit --allow-empty takes it:\n' +
		'  No picture: it looks the same, only the wait is shorter';
}

export function goLive(root, day, commit, title) {
	if (!releaseDay(day)) throw new Error(`"${day}" is not a date like 2026-12-28`);
	const from = join(root, 'changes', NEXT), to = join(root, 'changes', day);
	const names = existsSync(from) ? readdirSync(from).filter((name) => !name.startsWith('.')) : [];
	if (!names.some((name) => isChangeNotePath(`changes/${NEXT}/${name}`))) throw new Error('No notes are waiting.');
	if (existsSync(to)) throw new Error(`changes/${day} is there already. A second update on one day is ${day}-2.`);
	const problems = findProblems(root);
	if (problems.length) throw new Error(problems.join('\n'));
	mkdirSync(to);
	for (const name of names) renameSync(join(from, name), join(to, name));
	writeFileSync(join(to, 'release.json'), `${JSON.stringify({ commit, ...(title ? { title } : {}) }, null, 2)}\n`);
	return names.length;
}

const oneLine = (text) => text.replace(/\n+(?=\s*[-*] )/g, '\n').replace(/\n\n+/g, '\n');
const bullet = (note, text) => `- **${note.area}**:${/^[-*] /.test(text) ? '\n' : ' '}${oneLine(text)}`.replace(/\n/g, '\n  ');

/** The name a picture gets in the room: the card puts a picture at the line it is named after (frontend/src/lib/posts/postParts.ts). */
const uploadName = (note) => `${note.headline.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}${note.picture.slice(note.picture.lastIndexOf('.'))}`;

/** The pictures of the post, in the order they are attached: the cover, then those of the headlines. */
export function roomPictures(release, files) {
	const cover = files.find((name) => COVER.test(name));
	return [
		...(cover ? [{ file: cover, as: cover }] : []),
		...release.notes.filter((note) => note.headline && note.picture).map((note) => ({ file: note.picture, as: uploadName(note) }))
	];
}

/**
 * Markdown. In the room it is a card with the headlines, and the Reader has all of it.
 * `named` is the title of the update, when it has one.
 */
export function printRelease(release, place, named = '') {
	const day = releaseDay(release.id);
	const date = day ? day.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', ...(named ? {} : { year: 'numeric' }) }) : 'Not live yet';
	const told = release.notes.filter((note) => note.text), count = `${told.length} ${told.length === 1 ? 'change' : 'changes'}`;
	const title = named || `What's new, ${date}`;
	const lines = place === 'room' ? [`# ${title}`, '', named ? `${date} · ${count}` : count] : [`## ${title}`, ...(named ? ['', date] : [])];
	const headlines = place === 'room' ? told.filter((note) => note.headline) : [];
	if (headlines.length) lines.push('', ...headlines.map((note) => bullet({ area: note.headline }, note.text)));
	for (const kind of CHANGE_KINDS) {
		const notes = told.filter((note) => note.kind === kind && !headlines.includes(note));
		if (!notes.length) continue;
		lines.push('', `${place === 'room' ? '##' : '###'} ${TITLES[kind]}`);
		for (const note of notes) {
			const links = place === 'github' && note.prs.length ? ` (${note.prs.map((pr) => `[#${pr}](${REPOSITORY}/pull/${pr})`).join(', ')})` : '';
			// The text goes on from the headline, so here it stands in front.
			lines.push(bullet(note, note.headline ? `${note.headline}${/^[-*] /.test(note.text) ? ':\n' : '. '}${note.text}` : note.text) + links);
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
	// Programs of their own, because they need the packages of the app and a browser.
	const pictures = { picture: 'take.mjs', tour: 'tour.mjs' }[command];
	if (pictures) return spawnSync(process.execPath, [join(root, 'frontend/scripts/pictures', pictures), ...rest], { stdio: 'inherit' }).status ?? 1;
	if (command === 'check') {
		const problems = findProblems(root), base = option('--base');
		if (base) {
			// What this branch did, not what happened on the base meanwhile. Files not committed yet count too.
			const start = git('merge-base', base, 'HEAD');
			const list = (...args) => git('diff', '--name-only', '-z', ...args, start).split('\0').filter(Boolean);
			const loose = git('ls-files', '--others', '--exclude-standard', '-z').split('\0').filter(Boolean);
			const changed = [...list(), ...loose], added = [...list('-M100%', '--diff-filter=AM'), ...loose], messages = git('log', '--format=%B', `${start}..HEAD`);
			const notes = readNotes(root).filter((note) => added.includes(note.path));
			// A file that only moved or went away looks like nothing. One that moved and changed counts as new.
			for (const missing of [missingNote({ changed, added, messages }), missingPicture({ changed: added, notes, messages })]) if (missing) problems.push(missing);
			const bare = bareNotes(notes);
			if (!problems.length && bare.length && added.some(isLookFile)) console.log(`Without a picture, in case people can see that change too: ${bare.map((note) => note.path).join(', ')}`);
		}
		if (problems.length) { console.error(problems.join('\n')); return 1; }
		console.log(`${readNotes(root).length} change notes, all readable`);
		return 0;
	}
	if (command === 'live') {
		const count = goLive(root, named ?? '', git('rev-parse', 'HEAD'), option('--title'));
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
		const folder = join(root, 'changes', release.id), about = join(folder, 'release.json');
		console.log(printRelease(release, place, existsSync(about) ? JSON.parse(readFileSync(about, 'utf8')).title : ''));
		const pictures = place === 'room' ? roomPictures(release, readdirSync(folder)) : [];
		if (pictures.length) console.error(`\nPictures to post with it, in this order and under these names:\n${pictures.map(({ file, as }) => `${join('changes', release.id, file)}  as  ${as}`).join('\n')}`);
		return 0;
	}
	console.error(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1, 11).map((line) => line.replace(/^\/\/ ?/, '')).join('\n'));
	return 2;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	try { process.exitCode = main(); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
