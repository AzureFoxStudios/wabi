// Encrypted backups across the update, with the real programs of both versions
// (docs/deployment/BACKUP_AND_RECOVERY.md, "Candidate encrypted stopped-instance
// tool", and docs/deployment/LIVE_CHECKPOINT_ARCHIVE.md). What the old version
// made opens with the new one and holds everything. What the new version makes,
// the old one refuses, and it leaves nothing half done.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { announcedFiles, announcedRows } from './announced.mjs';
import { copyHome, freePort, newSecret, onlyThisMachine, open, pause, start, stop } from './server.mjs';
import { rowsWrittenBy } from './stored.mjs';

export async function rehearseEncrypted({ root, base, world, older, newer, oldTool, newTool, say, expect, compareRows, compareFiles, moveTo }) {
	const folder = join(root, 'encrypted');
	await mkdir(folder, { mode: 0o700 });
	const tool = (program, command, options) => {
		const words = Object.entries(options).flatMap(([name, value]) => value === true ? [`--${name}`] : [`--${name}`, String(value)]);
		const { status, stdout, stderr } = spawnSync(program, [command, ...words], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: root } });
		return { worked: status === 0, said: `${stdout}${stderr}`.trim().split('\n').slice(-3).join(' ').slice(0, 400) };
	};
	const works = (title, { worked, said }) => { expect(title, worked, said); return worked; };
	const key = join(folder, 'identity.agekey'), recipient = /age1[0-9a-z]+/.exec(tool(oldTool, 'keygen', { 'identity-file': key }).said)?.[0];
	assert.ok(recipient, 'the old tool makes a key');
	const save = (program, home, output) => tool(program, 'export', { 'data-dir': `${home}/data`, 'uploads-dir': `${home}/uploads`, recipient, output });
	const unpack = (program, input, target, more) => tool(program, 'restore', { input, 'identity-file': key, 'target-root': target, ...more });

	const was = await rowsWrittenBy(newer, base), oldKey = (await readFile(`${base}/data/jwt_secret`, 'utf8')).trim();
	/** The new version starts on it, and every row, upload and side file is there. `answer`: to a sign-in from before. */
	async function holdsEverything(title, home, { answer = 401, rows = announcedRows.restore, files = announcedFiles.restore } = {}) {
		await cp(`${base}/port`, `${home}/port`);
		const server = await start(newer, home), here = moveTo(world, server);
		const { status } = await here.people.owner.lasting(oldKey).call('/api/user/me');
		expect(`${title}: a sign-in from before`, status === answer, status);
		await stop(server);
		compareRows(title, was, await rowsWrittenBy(newer, home), rows);
		// The tool gives every file to its owner alone.
		await compareFiles(title, base, home, [...files, { line: / may be read by others than before \(\d+ -> 600\)$/ }]);
	}

	const moved = await copyHome(base, join(root, 'encrypted-moved'));
	await stop(await start(newer, moved));
	for (const [title, home, packer, unpacker] of [
		['a stopped backup of the old version', base, oldTool, newTool],
		['the same, unpacked by the old tool', base, oldTool, oldTool],
		['a stopped backup of the old version, made by the new tool', base, newTool, newTool],
		['a stopped backup of the new version', moved, newTool, newTool]
	]) {
		const name = title.replace(/[^a-z]+/g, '-'), archive = join(folder, `${name}.age`), target = join(root, `from-${name}`);
		if (works(`${title}: is made`, save(packer, home, archive)) && works(`${title}: is unpacked`, unpack(unpacker, archive, target))) await holdsEverything(title, target);
	}

	// A planned move to another machine, each with its own version.
	const left = await copyHome(base, join(root, 'encrypted-left')), arrived = join(root, 'encrypted-arrived'), parcel = join(folder, 'move.age'), receipt = join(folder, 'move.json');
	const steps = [
		['the old machine is closed', () => tool(oldTool, 'fence-stopped', { 'data-dir': `${left}/data` })],
		['its data is packed', () => save(oldTool, left, parcel)],
		['the new machine unpacks it', () => unpack(newTool, parcel, arrived, { 'controlled-move': true })],
		['the old machine signs for it', () => tool(oldTool, 'fence-stopped', { 'data-dir': `${left}/data`, archive: parcel, receipt })],
		['the new machine opens it', () => tool(newTool, 'activate-restored', { 'target-root': arrived, receipt })]
	];
	if (steps.every(([step, take]) => works(`a move to another machine: ${step}`, take()))) {
		await holdsEverything('a move to another machine', arrived, { answer: 200, rows: {}, files: announcedFiles.update });
		expect('a move to another machine: the old one stays closed', Boolean((await open(older, left)).refusal), 'it starts');
	}

	/** Asks the running server for a backup, as an operator does. */
	async function live(program, name) {
		const home = await copyHome(base, join(root, `encrypted-live-${name}`)), backups = join(folder, `live-${name}`), secret = newSecret(), port = await freePort();
		await mkdir(backups, { mode: 0o700 });
		const server = await start(program, home, { env: {
			WABI_OPERATOR_SECRET: secret, WABI_OPERATOR_PORT: String(port), WABI_CHECKPOINT_DIR: backups, WABI_CHECKPOINT_RECIPIENT: recipient, WABI_CHECKPOINT_MIN_FREE_BYTES: String(64 << 20)
		} });
		const door = async method => (await fetch(onlyThisMachine(`http://127.0.0.1:${port}/api/operator/checkpoints/`), { method, headers: { 'x-operator-secret': secret } })).json();
		const { id } = await door('POST');
		let job;
		do { await pause(100); job = (await door('GET')).jobs.find(entry => entry.id === id); } while (!['ready', 'failed'].includes(job.phase));
		await stop(server);
		expect(`a backup of the running ${name} version: is made`, job.phase === 'ready', job.failureCode);
		const receiptFile = join(folder, `live-${name}.json`);
		await writeFile(receiptFile, JSON.stringify(job.receipt), { mode: 0o600 });
		return { archive: join(backups, `${id}.age`), receiptFile };
	}
	const lives = { old: await live(older, 'old'), new: await live(newer, 'new') };
	for (const [name, { archive, receiptFile }] of Object.entries(lives)) {
		const title = `a backup of the running ${name} version`, target = join(root, `from-live-${name}`);
		if (!works(`${title}: is unpacked`, unpack(newTool, archive, target))) continue;
		works(`${title}: is checked`, tool(newTool, 'verify-inactive', {
			'target-root': target, input: archive, 'identity-file': key, 'source-receipt': receiptFile, 'max-bytes': 256 << 20, 'max-entries': 100_000, 'timeout-seconds': 300
		}));
		await cp(`${base}/port`, `${target}/port`);
		expect(`${title}: no server starts on it`, Boolean((await open(newer, target)).refusal), 'it starts');
	}

	for (const [title, archive] of [['a backup of the running new version', lives.new.archive], ['a stopped backup of the new version', join(folder, 'a-stopped-backup-of-the-new-version.age')]]) {
		const target = join(root, `old-tool-${title.replace(/[^a-z]+/g, '-')}`), { worked, said } = unpack(oldTool, archive, target);
		console.log(`    ${title}: the old tool ${worked ? 'unpacks it' : `says: ${said}`}`);
		if (!worked) { expect(`${title}: the old tool leaves nothing behind`, !existsSync(target), 'a folder is there'); continue; }
		await cp(`${base}/port`, `${target}/port`);
		expect(`${title}: the old version does not start on it`, Boolean((await open(older, target)).refusal), 'it starts');
	}
	say('encrypted backups: made, unpacked and started across the two versions');
}
