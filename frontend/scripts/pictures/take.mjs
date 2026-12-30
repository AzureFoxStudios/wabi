// The picture of one change: `node scripts/changes.mjs picture <note>` starts this. changes/README.md says how to use it.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { basename, dirname, join, relative } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readChangeNote } from '../../../shared/changeNotes.ts';
import { toWebp } from './camera.mjs';
import { cache, git, keepNewest, project, serverProgram } from './server-program.mjs';

const frontend = join(project, 'frontend');
/** Pictures that are not for the note: other themes, the phone, notes that are live already. Git leaves them alone. */
const extras = join(frontend, 'test-results/pictures'), work = join(frontend, 'test-results/.pictures');

const HELP = `The picture of one change (changes/README.md):

  node scripts/changes.mjs picture <note>       changes/next/<note>.webp, by the steps in changes/next/<note>.mjs
  node scripts/changes.mjs picture 2026-12-30/project-calendar     a note that is live already

These try something and leave the note's picture alone:
  --theme <name>        in this theme
  --phone               on a phone
  --before [<commit>]   beside the same picture of an older version; without a commit, of main where this branch left it`;

const STEPS = (note) => `// The way to the picture of this change: node scripts/changes.mjs picture ${note}
// Ways to the screens: frontend/scripts/pictures/screens.mjs. Who and what is there: frontend/scripts/pictures/night-crew.mjs
// All optional: export const look = { theme: 'aero', phone: true, as: 'mira', width: 1000, before: '4c13ca81c' };

/** Also handed over: world (people, rooms, ways to add messages and cards), visit('nora') for her page, phone, and old (this is the version before). */
export default async ({ page, open }) => {
	await open.room('general');
	// Give back the part that changed, not the whole app. Several parts: [one, two]
	return page.locator('.composer');
};
`;

const stop = (message, code = 1) => { console.error(message); process.exit(code); };
const here = (path) => relative(process.cwd(), path) || '.';

/** Note and wishes from the command line. */
function read(args) {
	const wishes = {};
	let note;
	for (let arg; (arg = args.shift()) !== undefined;) {
		if (arg === '--theme') wishes.theme = args.shift() ?? stop('--theme needs the name of a theme, like aero', 2);
		else if (arg === '--phone') wishes.phone = true;
		else if (arg === '--before') wishes.before = args[0] && !args[0].startsWith('-') && note ? args.shift() : git(['merge-base', 'HEAD', 'origin/main']);
		else if (arg.startsWith('-') || note) stop(HELP, arg === '--help' ? 0 : 2);
		else note = arg.replace(/^.*changes\//, '').replace(/\.(?:md|mjs|webp|png|jpg)$/, '');
	}
	if (!note) stop(HELP, 2);
	return { note: note.includes('/') ? note : `next/${note}`, wishes };
}

/**
 * The packages of the app. A worktree often has none, and one with the same package list lends its own through
 * a link. In a worktree the link goes away again: `npm ci` would follow it and empty the other's folder.
 */
function lendPackages(folder) {
	if (existsSync(join(folder, 'node_modules'))) return;
	const list = readFileSync(join(folder, 'package-lock.json'), 'utf8');
	const others = [frontend, ...git(['worktree', 'list', '--porcelain']).split('\n').filter((line) => line.startsWith('worktree ')).map((line) => join(line.slice(9), 'frontend'))];
	const lender = others.find((other) => existsSync(join(other, 'node_modules/playwright')) && existsSync(join(other, 'package-lock.json')) && readFileSync(join(other, 'package-lock.json'), 'utf8') === list);
	rmSync(join(folder, 'node_modules'), { force: true }); // a link that leads nowhere
	if (lender) {
		symlinkSync(realpathSync(join(lender, 'node_modules')), join(folder, 'node_modules'));
		if (folder === frontend) {
			process.once('exit', () => rmSync(join(folder, 'node_modules'), { force: true }));
			for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(signal, () => process.exit(1)); // also after Ctrl-C
		}
		return;
	}
	console.log('Installing the packages of the app, which takes a minute or two …');
	if (spawnSync('npm', ['ci', '--no-audit', '--no-fund'], { cwd: folder, stdio: ['ignore', 'ignore', 'inherit'] }).status) stop('The packages could not be installed.');
}

/** The app as it was at that commit: a copy in the cache. */
function olderApp(commit) {
	const id = git(['rev-parse', '--verify', `${commit}^{commit}`]), folder = join(cache, 'app', id);
	if (!existsSync(join(folder, 'frontend/package-lock.json'))) {
		mkdirSync(folder, { recursive: true });
		const parcel = join(folder, 'app.tar'), parts = git(['ls-tree', '--name-only', id, '--', 'frontend', 'shared', 'packages', 'changes']).split('\n');
		git(['archive', '--output', parcel, id, ...parts]);
		execFileSync('tar', ['-xf', parcel, '-C', folder]);
		rmSync(parcel);
		keepNewest(join(cache, 'app'), 4);
	}
	lendPackages(join(folder, 'frontend'));
	return { id, app: join(folder, 'frontend') };
}

/** One picture at a time on one computer: each starts a server, the app and a browser. Whoever holds this door takes one. */
async function alone(door = 48613) {
	for (let second = 0; second < 900; second++) {
		const hold = createServer();
		if (await new Promise((resolve) => { hold.once('error', () => resolve(false)); hold.listen(door, '127.0.0.1', () => resolve(true)); })) return hold.unref();
		if (!second) console.log('Another picture is being taken on this computer. This one waits for it …');
		await pause(1000);
	}
	stop(`Something has held port ${door} of this computer for 15 minutes. If no other picture is being taken, close it and try again.`);
}

const { note, wishes } = read(process.argv.slice(2));
const path = join(project, 'changes', note), name = basename(note), steps = `${path}.mjs`;
if (!existsSync(`${path}.md`)) stop(`There is no note ${here(`${path}.md`)}. Write it first, or look at the name again.`);
if (!existsSync(steps)) {
	writeFileSync(steps, STEPS(name));
	stop(`${here(steps)} is new. Write in there how to get to what changed, then run this again.`);
}
const { look: own = {} } = await import(pathToFileURL(steps).href);
const look = { ...own, ...wishes };

const began = Date.now();
lendPackages(frontend);
await alone();
process.env.WABI_SMOKE_SERVER_BINARY = serverProgram();
for (const folder of [extras, work]) mkdirSync(folder, { recursive: true });
/** What the whole window looked like, for a look around. */
const windowOf = (old) => join(extras, `${name}-window${old ? '-before' : ''}`);
for (const old of [true, false]) for (const kind of ['jpg', 'txt']) rmSync(`${windowOf(old)}.${kind}`, { force: true });
const versions = [{ app: frontend, name: 'After' }];
if (look.before) versions.unshift({ ...olderApp(look.before), name: 'Before' });
const shots = [];
for (const { app, id, name: version } of versions) {
	if (look.before) console.log(id ? `Before, ${id.slice(0, 9)}:` : 'After:');
	const out = join(work, version), job = { steps, look, old: Boolean(id), png: `${out}.png`, about: `${out}.json`, window: windowOf(id) };
	// Under Vite the first opening of a screen compiles it. The cache of the packages stays with the version, and two versions never share one.
	const env = { ...process.env, WABI_SMOKE_VITE_CACHE: process.env.WABI_SMOKE_VITE_CACHE ?? join(id ? dirname(app) : work, 'vite') };
	if (spawnSync(process.execPath, [fileURLToPath(new URL('./one-version.mjs', import.meta.url)), JSON.stringify(job)], { cwd: app, env, stdio: 'inherit' }).status !== 0) process.exit(1);
	shots.push({ ...JSON.parse(readFileSync(job.about, 'utf8')), png: readFileSync(job.png), ...(look.before ? { name: version } : {}) });
}
const { chromium } = await import('playwright');
const browser = await chromium.launch({ executablePath: process.env.WABI_SMOKE_CHROMIUM_PATH || undefined });
const picture = await toWebp(browser, shots);
await browser.close();

const forNote = note.startsWith('next/') && !Object.keys(wishes).length;
const target = forNote ? `${path}.webp` : join(extras, `${[name, wishes.theme, wishes.phone && 'phone', wishes.before && 'before'].filter(Boolean).join('-')}.webp`);
writeFileSync(target, picture.bytes);
console.log(`\n${here(target)}  ${picture.width} × ${picture.height}, ${Math.round(picture.bytes.length / 1024)} KB, after ${Math.round((Date.now() - began) / 1000)} s. Look at it.
The whole window, with a frame around the picture: ${here(windowOf())}.jpg   All words and buttons there: the same name with .txt`);
const { width, height } = picture.shown, small = Math.round(100 * Math.min(520 / width, 320 / height));
if (small < 65) console.log(`What's new has room for 520 × 320 and shows this part, ${width} × ${height}, at ${small} % of its size. If its words matter, show a smaller part.`);
const upper = Math.round((100 * 9 * width) / (16 * height));
const head = readChangeNote(`changes/${note}.md`, readFileSync(`${path}.md`, 'utf8'));
if (head.headline && upper < 95) console.log(`The note is a headline, and What's new cuts its picture to 16:9: only the upper ${upper} % shows. Put what matters there, or show a wider part.`);
if (wishes.before) console.log(`To keep this pair for the note: export const look = { before: '${versions[0].id.slice(0, 9)}' };`);
if (forNote && head.picture !== basename(target)) console.log(`Put it into ${here(`${path}.md`)}:\npicture: ${basename(target)}\npicture-text: what it shows, in one sentence`);
