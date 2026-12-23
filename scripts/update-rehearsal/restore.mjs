// The way back an owner really has: the backup made before the update. The
// commands are not repeated here, they are read out of the runbook and run as
// they stand, so a step that does not work is a fault of the runbook.
// Only the made-up places in them are replaced: folders, programs, the port.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { announcedRows } from './announced.mjs';
import { fingerprints, start, stop } from './server.mjs';
import { rowsWrittenBy } from './stored.mjs';

const runbook = new URL('../../docs/deployment/BACKUP_AND_RECOVERY.md', import.meta.url);

/** The first shell block after a heading (or after some words) of the runbook. */
export function block(text, after) {
	const at = text.indexOf(after);
	assert.ok(at >= 0, `the runbook no longer says "${after}"; the rehearsal has to follow it`);
	const [, code] = /```bash\n([\s\S]*?)```/.exec(text.slice(at)) ?? [];
	assert.ok(code, `no commands after "${after}"`);
	return code;
}

export async function rehearseRestore({ root, base, world, older, newer, say, report, look, compare, compareRows, compareFiles, announcedFiles, moveTo, announced, before, tool }) {
	const text = await readFile(runbook, 'utf8');
	const site = join(root, 'site', 'wabi');
	const elsewhere = join(root, 'restored-site');
	await mkdir(`${site}/data`, { recursive: true });
	await cp(`${base}/data`, `${site}/data/wabi-server`, { recursive: true, preserveTimestamps: true });
	await cp(`${base}/uploads`, `${site}/uploads`, { recursive: true, preserveTimestamps: true });
	for (const place of [site, elsewhere, join(root, 'site', 'wabi-set-aside', 'after-update-tried')]) { await mkdir(place, { recursive: true }); await cp(`${base}/port`, `${place}/port`); }
	await writeFile(`${site}/.env`, 'MADE_UP=1\n', { mode: 0o600 });
	const run = (title, code, cwd) => {
		const lines = code.split('\n').map(line => line.trim()).filter(line => line && !line.startsWith('#'));
		// Starting the server and asking whether it is ready is done below, on a port of its own.
		const ownWork = line => /^curl |wabi-server --data-dir/.test(line);
		const real = line => line.replaceAll('/srv/wabi-restored', elsewhere).replaceAll('/path/to/wabi-instance-snapshot', tool ?? 'NO-TOOL-GIVEN');
		for (const line of lines) console.log(`    ${ownWork(line) ? '(done by the rehearsal, on its own port)' : '$'} ${real(line).replaceAll(root, '…')}`);
		const { status, stdout, stderr } = spawnSync('bash', ['-ec', lines.filter(line => !ownWork(line)).map(real).join('\n')], { cwd, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: root } });
		if (stdout.trim()) console.log(`    ${stdout.trim().replaceAll(root, '…').split('\n').join('\n    ')}`);
		if (status !== 0) { say(`the runbook's ${title} stops: ${stderr.trim()}`); report.findings.push({ title: `runbook: ${title}`, words: stderr.trim() }); }
		return status === 0;
	};
	say('the backup before the update, as the runbook says');
	assert.ok(run('backup', block(text, '### Binary (cargo) example'), site), 'the backup of the runbook works');

	const settings = home => ({ WABI_UPLOADS_DIR: `${home}/uploads`, WABI_LOG_DIR: `${home}/logs` });
	const serve = (program, home, data) => start(program, home, data ? { env: { WABI_UPLOADS_DIR: `${data}/uploads` }, dataDir: `${data}/wabi-server` } : { env: settings(home), dataDir: `${home}/data/wabi-server` });
	say('the update, and an hour of use');
	let server = await serve(newer, site);
	const { owner } = moveTo(world, server).people;
	await owner.connect(); await owner.enter(world.rooms.lobby); const after = await owner.say(world.rooms.lobby, 'written after the update'); owner.disconnect();
	await stop(server);

	say('taking the update back, as the runbook says');
	const backup = join(root, 'site', 'wabi-backups');
	const kept = await fingerprints(backup);
	run('restore', block(text, 'restoring the example backup above into a new, empty directory is'), site);
	assert.deepEqual(await fingerprints(backup), kept, 'restoring leaves the backup as it was');
	await check('restored elsewhere', elsewhere);
	run('way back on the same machine', block(text, '### Taking back an update on the same machine'), site);
	run('new sign-in key', '/path/to/wabi-instance-snapshot rotate-signing-key --data-dir data/wabi-server', site);
	await check('taken back in place', site);
	server = await serve(newer, join(root, 'site', 'wabi-set-aside', 'after-update-tried'), join(root, 'site', 'wabi-set-aside', 'after-update')).catch(error => { report.findings.push({ title: 'the data set aside', words: error.message }); return undefined; });
	if (server) {
		const { owner: again } = moveTo(world, server).people;
		await again.connect();
		assert.ok((await again.enter(world.rooms.lobby)).some(message => message.id === after), 'the data that was set aside still opens with the new version');
		again.disconnect(); await stop(server);
		say('the data that was set aside still opens with the new version, with what was written since');
	}

	async function check(title, home) {
		const server = await serve(older, home);
		// Signed with the key from before, as the people's devices still hold it.
		const oldKey = (await readFile(`${base}/data/jwt_secret`, 'utf8')).trim();
		const old = (await world.people.owner.on(server).lasting(oldKey).call('/api/user/me')).status;
		say(`${title}: ready after ${Math.round(server.readyMs)} ms; a sign-in from before the backup answers ${old}`);
		assert.equal(old, 401, 'the runbook says that every old sign-in stops working');
		const here = moveTo(world, server);
		for (const [name, person] of Object.entries(here.people)) if (!person.bot && !/^guest/.test(name) && name !== 'member_08') await person.signIn();
		const viewers = ['owner', 'admin_one', 'moderator', 'member_01', 'member_02', 'member_03', 'member_05', 'bot_helper', 'nobody'];
		compare(title, here, Object.fromEntries(viewers.map(name => [name, before[name]])), await look(here, server, { viewers }), announced.restore);
		await here.people.owner.connect();
		const there = (await here.people.owner.enter(world.rooms.lobby)).some(message => message.id === after);
		here.people.owner.disconnect();
		assert.ok(!there, 'what was written after the update is not in the backup');
		await stop(server);
		// Laid out as the backup's source is, for the comparison of everything stored.
		const flat = `${home}-flat`;
		await cp(`${home}/data/wabi-server`, `${flat}/data`, { recursive: true, preserveTimestamps: true });
		await cp(`${home}/uploads`, `${flat}/uploads`, { recursive: true, preserveTimestamps: true });
		await cp(`${base}/port`, `${flat}/port`);
		compareRows(title, await rowsWrittenBy(older, base), await rowsWrittenBy(older, flat), announcedRows.restore);
		await compareFiles(title, base, flat, announcedFiles.restore);
		say(`${title}: what was written after the update is gone, as the runbook says`);
	}
}
