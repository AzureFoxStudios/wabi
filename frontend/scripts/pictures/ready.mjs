// What has to be there before a picture can be taken: nobody else at it on this computer, the packages of the
// app, and for a "before" the app as it was. Whatever is made here gets its name only when it is whole, so a
// run that was cut off leaves nothing half done for the next one.
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { cache, git, keepNewest, project } from './server-program.mjs';

export const frontend = join(project, 'frontend');

/** One picture or tour at a time on one computer: each starts a server, the app and a browser. Whoever holds this door takes one. */
export async function alone(door = 48613) {
	for (let second = 0; second < 1800; second++) {
		const hold = createServer();
		if (await new Promise((resolve) => { hold.once('error', () => resolve(false)); hold.listen(door, '127.0.0.1', () => resolve(true)); })) return hold.unref();
		if (!second) console.log('Another picture, or a tour, is being taken on this computer. This one waits for it …');
		await pause(1000);
	}
	throw new Error(`Something has held port ${door} of this computer for half an hour. If no other picture and no tour is being taken, close it and try again.`);
}

/** The same files under a second name. That takes a second and no room, and emptying one folder leaves the other whole. */
export function twinOf(from, to, top = true) {
	mkdirSync(to);
	for (const one of readdirSync(from, { withFileTypes: true })) {
		if (top && /^\.(?:vite|cache)/.test(one.name)) continue; // what a server or a test has put in there for itself
		const there = join(from, one.name), here = join(to, one.name);
		if (one.isDirectory()) twinOf(there, here, false);
		else if (one.isSymbolicLink()) symlinkSync(readlinkSync(there), here);
		else if (top) copyFileSync(there, here); // npm's own list, which it changes in place
		else linkSync(there, here);
	}
}

/** Whether npm has put all the packages of this list into the folder. It writes down there what it did, and that last. */
export function holds(folder, { packages }) {
	try {
		const { packages: done } = JSON.parse(readFileSync(join(folder, 'node_modules/.package-lock.json'), 'utf8'));
		return Object.entries(packages).every(([path, { version, optional }]) => !path || optional || done[path]?.version === version);
	} catch { return false; }
}

/** The packages of the app for a folder that has none. Another worktree may have the same ones already. */
export function lendPackages(folder) {
	const packages = join(folder, 'node_modules'), inCache = folder !== frontend;
	// A folder in the cache has them on loan, and the lender may have got other ones since.
	if (inCache && lstatSync(packages, { throwIfNoEntry: false })?.isSymbolicLink()) rmSync(packages);
	if (existsSync(packages)) return;
	const list = JSON.parse(readFileSync(join(folder, 'package-lock.json'), 'utf8'));
	const others = [frontend, ...git(['worktree', 'list', '--porcelain']).split('\n').filter((line) => line.startsWith('worktree ')).map((line) => join(line.slice(9), 'frontend'))];
	const lender = others.find((other) => holds(other, list));
	rmSync(packages, { force: true }); // a link that leads nowhere
	// Nobody runs `npm ci` in the cache, so a link is enough there. In a worktree npm would follow it and empty the other's folder.
	if (lender && inCache) return symlinkSync(realpathSync(join(lender, 'node_modules')), packages);
	const top = join(folder, 'test-results');
	mkdirSync(top, { recursive: true });
	for (const left of readdirSync(top).filter((name) => name.startsWith('packages-'))) rmSync(join(top, left), { recursive: true, force: true });
	const half = mkdtempSync(join(top, 'packages-')), whole = join(half, 'node_modules');
	try {
		if (lender) try { twinOf(realpathSync(join(lender, 'node_modules')), whole); } catch { rmSync(whole, { recursive: true, force: true }); } // another disk
		if (!existsSync(whole)) {
			console.log('Installing the packages of the app, which takes a minute or two …');
			for (const file of ['package.json', 'package-lock.json']) copyFileSync(join(folder, file), join(half, file));
			const { status, error } = spawnSync('npm', ['ci', '--no-audit', '--no-fund'], { cwd: half, stdio: ['ignore', 'ignore', 'inherit'] });
			if (status !== 0) throw new Error(`The packages could not be installed${error ? `: ${error.message}` : ''}. Try "npm ci" in ${folder}.`);
		}
		renameSync(whole, packages);
	} finally { rmSync(half, { recursive: true, force: true }); }
}

/** The commit with this name. */
export function commit(name) {
	try { return git(['rev-parse', '--verify', '--quiet', `${name}^{commit}`]); } catch { throw new Error(`Git knows no commit "${name}" here. Look at the name again, or get it first: git fetch`); }
}

/** The app as it was at that commit: a copy in the cache, one for each worktree. */
export function olderApp(id) {
	const top = join(cache, 'app'), folder = join(top, `${id.slice(0, 12)}-${createHash('sha256').update(project).digest('hex').slice(0, 8)}`);
	if (!existsSync(folder)) {
		mkdirSync(top, { recursive: true });
		const half = mkdtempSync(join(top, 'half-')), parcel = join(half, 'app.tar');
		try {
			git(['archive', '--output', parcel, id, ...git(['ls-tree', '--name-only', id, '--', 'frontend', 'shared', 'packages', 'changes']).split('\n')]);
			execFileSync('tar', ['-xf', parcel, '-C', half]);
			rmSync(parcel);
			renameSync(half, folder);
		} finally { rmSync(half, { recursive: true, force: true }); }
	}
	utimesSync(folder, new Date(), new Date());
	keepNewest(top, 4);
	lendPackages(join(folder, 'frontend'));
	return join(folder, 'frontend');
}
