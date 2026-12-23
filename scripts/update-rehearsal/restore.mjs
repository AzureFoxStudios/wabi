// The way back an owner really has: the backup made before the update. The
// commands are not repeated here, they are read out of the runbook and run as
// they stand, so a step that does not work is a fault of the runbook.
// Only the made-up places in them are replaced: folders, programs, the port.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fingerprints, start, stop } from './server.mjs';

const runbook = new URL('../../docs/deployment/BACKUP_AND_RECOVERY.md', import.meta.url);

/** The first shell block after a heading (or after some words) of the runbook. */
export function block(text, after) {
	const at = text.indexOf(after);
	assert.ok(at >= 0, `the runbook no longer says "${after}"; the rehearsal has to follow it`);
	const [, code] = /```bash\n([\s\S]*?)```/.exec(text.slice(at)) ?? [];
	assert.ok(code, `no commands after "${after}"`);
	return code;
}

export async function rehearseRestore({ root, base, world, older, newer, say, report, look, compare, moveTo, announced, before, tool }) {
	const text = await readFile(runbook, 'utf8');
	const site = join(root, 'site', 'wabi');
	const elsewhere = join(root, 'restored-site');
	await mkdir(`${site}/data`, { recursive: true });
	await cp(`${base}/data`, `${site}/data/wabi-server`, { recursive: true, preserveTimestamps: true });
	await cp(`${base}/uploads`, `${site}/uploads`, { recursive: true, preserveTimestamps: true });
	for (const place of [site, elsewhere]) { await mkdir(place, { recursive: true }); await cp(`${base}/port`, `${place}/port`); }
	await writeFile(`${site}/.env`, 'MADE_UP=1\n', { mode: 0o600 });
	const run = (title, code, cwd) => {
		const lines = code.replaceAll('/srv/wabi-restored', elsewhere).replaceAll('/path/to/wabi-instance-snapshot', tool ?? 'NO-TOOL-GIVEN').replaceAll('/path/to/wabi-server', older)
			.split('\n').filter(line => line.trim() && !line.trim().startsWith('#'));
		// Starting the server and asking whether it is ready is done below, on a free port.
		const doing = lines.filter(line => !/^curl |wabi-server --data-dir/.test(line));
		const left = lines.filter(line => !doing.includes(line));
		for (const line of doing) console.log(`    $ ${line.replaceAll(root, '…')}`);
		for (const line of left) console.log(`    (the rehearsal does this itself, on a free port) ${line.replaceAll(root, '…')}`);
		const script = `set -e\n${title === 'restore' ? doing.join('\n').replaceAll('../wabi-backups', join(root, 'site', 'wabi-backups')) : doing.join('\n')}`;
		const { status, stdout, stderr } = spawnSync('bash', ['-c', script], { cwd, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: root } });
		if (stdout.trim()) console.log(`    ${stdout.trim().replaceAll(root, '…').split('\n').join('\n    ')}`);
		if (status !== 0) { say(`the runbook's ${title} stops: ${stderr.trim()}`); report.findings.push({ title: `runbook: ${title}`, words: stderr.trim() }); }
		return status === 0;
	};
	say('the backup before the update, as the runbook says');
	assert.ok(run('backup', block(text, '### Binary (cargo) example'), site), 'the backup of the runbook works');

	const settings = home => ({ WABI_UPLOADS_DIR: `${home}/uploads`, WABI_LOG_DIR: `${home}/logs` });
	const serve = (program, home) => start(program, home, { env: settings(home), dataDir: `${home}/data/wabi-server` });
	say('the update, and an hour of use');
	let server = await serve(newer, site);
	const owner = world.people.owner.on(server);
	await owner.connect(); await owner.enter(world.rooms.lobby); const after = await owner.say(world.rooms.lobby, 'written after the update'); owner.disconnect();
	await stop(server);

	say('taking the update back, as the runbook says');
	const backup = join(root, 'site', 'wabi-backups');
	const kept = await fingerprints(backup);
	run('restore', block(text, 'restoring the example backup above into a new, empty directory is'), site);
	assert.deepEqual(await fingerprints(backup), kept, 'restoring leaves the backup as it was');
	server = await serve(older, elsewhere);
	const here = moveTo(world, server);
	const old = (await here.people.owner.call('/api/user/me')).status;
	say(`a sign-in from before the backup answers ${old} after the restore`);
	report.restore = { signInFromBefore: old, readyMs: Math.round(server.readyMs) };
	for (const [name, person] of Object.entries(here.people)) if (!person.bot && !/^guest/.test(name) && !['member_08'].includes(name)) await person.signIn();
	const viewers = ['owner', 'admin_one', 'moderator', 'member_01', 'member_02', 'member_03', 'member_05', 'bot_helper', 'nobody'];
	const seen = await look(here, server, { viewers });
	compare('restored from the backup', here, Object.fromEntries(viewers.map(name => [name, before[name]])), seen, announced.restore ?? announced.bySelf);
	await here.people.owner.connect();
	const there = (await here.people.owner.enter(world.rooms.lobby)).some(message => message.id === after);
	here.people.owner.disconnect();
	assert.ok(!there, 'what was written after the update is not in the backup');
	say('what was written after the update is gone, as the runbook says');
	await stop(server);
}
