// The rehearsal of an update, from the OLD server program to the NEW one and
// back, with made-up data on this machine only. See README.md.
//
//   node scripts/update-rehearsal/rehearse.mjs --old /path/old-wabi-server --new /path/new-wabi-server
//
// Optional: --messages 100000, --only update,back,... (parts), --data full,plain, --work FOLDER,
// --keep FOLDER (reuse the data filled by an earlier run), --old-tool and
// --new-tool (the two wabi-instance-snapshot programs, for the restore),
// --report FILE.json, --spoil NAME (see spoil.mjs: does the comparison notice?).
import assert from 'node:assert/strict';
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { announced, announcedRows } from './announced.mjs';
import { differences, grouped, named } from './compare.mjs';
import { Person, pause } from './client.mjs';
import { fill, moveTo } from './fill.mjs';
import { argument, copyHome, fingerprints, killHard, newSecret, open, sha256, start, stop, throwAway, twoPrograms, workFolder } from './server.mjs';
import { SPOILERS } from './spoil.mjs';
import { filesDifferences, notStored, rowsWrittenBy, settle, storedDifferences, storedRows } from './stored.mjs';
import { useNewVersion } from './use-new.mjs';
import { doorsNotTried, look, missingFromPicture } from './view.mjs';
import { load, save } from './world.mjs';

const usage = 'Usage: node scripts/update-rehearsal/rehearse.mjs --old OLD_SERVER --new NEW_SERVER';
const [older, newer] = await twoPrograms(usage);
const PARTS = ['update', 'killed', 'snapshot', 'back', 'restore', 'files', 'secrets'];
const wanted = (argument('--only') ?? PARTS.join()).split(',');
for (const part of wanted) assert.ok(PARTS.includes(part), `--only knows ${PARTS.join(', ')}; not ${part}`);
const messages = Number(argument('--messages') ?? 100_000);
const spoiler = argument('--spoil');
assert.ok(!spoiler || SPOILERS[spoiler], `--spoil knows ${Object.keys(SPOILERS).join(', ')}`);
const root = await workFolder('wabi-update-rehearsal-');
const kept = argument('--keep');
const clock = performance.now();
const say = text => console.log(`[${((performance.now() - clock) / 1000).toFixed(0).padStart(4)} s] ${text}`);
const report = { old: (await sha256(older)).slice(0, 16), new: (await sha256(newer)).slice(0, 16), closed: {}, compared: {}, back: {}, files: {}, findings: [] };
const short = value => { const text = value === undefined ? '(nothing)' : typeof value === 'string' ? value : JSON.stringify(value); return text.length > 150 ? `${text.slice(0, 150)}…` : text; };

/** Compares two pictures and sorts what differs into announced and not announced. */
function compare(title, world, before, after, rules) {
	const seenDoors = Object.values(before).reduce((sum, mine) => sum + Object.keys(mine).length, 0);
	assert.ok(seenDoors > 100, 'a comparison of nothing proves nothing');
	const list = named(differences(before, after), world), known = new Map(), rest = [];
	for (const entry of list) {
		const rule = rules.find(rule_ => rule_.applies(entry, world));
		if (rule) known.set(rule, (known.get(rule) ?? 0) + 1); else rest.push(entry);
	}
	const unknown = grouped(rest);
	say(`${title}: ${seenDoors} answers compared; ${list.length} differences, ${unknown.length} kinds not announced`);
	for (const [rule, list_] of known) console.log(`    announced: ${rule.text} (${list_})`);
	for (const group of unknown) {
		console.log(`    NOT ANNOUNCED: ${group.door} | ${group.where} | ${[...group.who].join(', ')} | ${short(group.was)} -> ${short(group.now)}`);
		report.findings.push({ title, door: group.door, where: group.where, who: [...group.who], was: short(group.was), now: short(group.now) });
	}
	report.compared[title] = { answers: seenDoors, announced: [...known.keys()].map(rule => rule.text), notAnnounced: unknown.length };
	return unknown;
}

/** Every stored row of two stopped copies. */
function compareRows(title, before, after, allowed) {
	const tables = storedDifferences(before, after);
	const bad = [];
	for (const [table, sorts] of Object.entries(tables)) for (const how of ['gone', 'changed', 'added']) if (sorts[how].length) {
		const rule = allowed[`${table} ${how}`];
		const line = `${sorts[how].length} rows of ${table} ${how}, such as ${sorts[how][0].slice(0, 120)}`;
		if (rule) console.log(`    announced: ${line}: ${rule}`); else { bad.push(line); console.log(`    NOT ANNOUNCED: ${line}`); report.findings.push({ title: `${title}: stored rows`, line }); }
	}
	say(`${title}: ${before.size} stored rows compared one by one; ${bad.length ? `${bad.length} kinds of difference not announced` : 'nothing lost and nothing changed that is not announced'}`);
}

// ---------------------------------------------------------------- filling
async function filled(name, options) {
	const home = join(kept ?? root, `base-${name}`);
	if (existsSync(`${home}/world.json`)) { say(`${name}: reusing ${home}`); return load(home); }
	await mkdir(home, { recursive: true });
	const server = await start(older, home);
	const world = await fill(server, { ...options, say: text => say(`${name}: ${text}`) });
	report.closed[`${name}: the old version stops`] = Math.round(await stop(server));
	await settle(older, home);
	await save(world, home);
	return world;
}
const [world, plain, large] = await Promise.all([filled('full', { messages: 2000 }), filled('plain', { messages: 300, settings: false }), messages > 2000 ? filled('large', { messages }) : undefined]);
const base = name => join(kept ?? root, `base-${name}`);
const LARGE_VIEWERS = ['owner', 'member_01', 'guest'];
for (const [name, value] of Object.entries(world.ids)) if (/refused/i.test(name) && value) say(`the old version refused while filling: ${name}: ${short(value)}`);
say(`doors not tried, for want of a made-up thing: ${doorsNotTried(world).join(', ')}`);

/** A picture of what everybody sees with this program on a copy of this data. */
async function picture_(program, from, name, people, { viewers, keep, before } = {}) {
	const home = await copyHome(from, join(root, name));
	if (before) await before(home);
	const server = await start(program, home);
	const seen = await look(moveTo(people, server), server, { viewers });
	report.closed[`${name}: start`] = Math.round(server.readyMs);
	report.closed[`${name}: stop`] = Math.round(await stop(server));
	if (!keep) await throwAway(home);
	return { seen, home };
}

// The old version read from its files, twice: what differs here changes by itself and is no fault of the update.
const pictures = {};
const oldPicture = async name => pictures[name] ??= (await picture_(older, base(name), `old-${name}`, { full: world, plain, large }[name], { viewers: name === 'large' ? LARGE_VIEWERS : undefined })).seen;
{
	for (const [name, people] of [['full', world], ['plain', plain]]) assert.deepEqual(missingFromPicture(people, await oldPicture(name)), [], `the old version shows everything that was put in (${name})`);
	say('the old version shows everything that was put in, so a loss can be noticed');
}

// ---------------------------------------------------------------- the update
if (wanted.includes('update')) {
	const again = await picture_(older, base('full'), 'old-full-again', world);
	compare('old version, restarted twice', world, await oldPicture('full'), again.seen, announced.bySelf);
	for (const [name, people] of Object.entries({ full: world, plain, ...(large ? { large } : {}) }).filter(([name]) => !argument('--data') || argument('--data').split(',').includes(name))) {
		const viewers = name === 'large' ? LARGE_VIEWERS : undefined;
		const before = await oldPicture(name);
		const home = await copyHome(base(name), join(root, `new-${name}`));
		if (spoiler && name === 'full') { say(`SPOILED ON PURPOSE: ${await SPOILERS[spoiler](home, people)}`); }
		const server = await start(newer, home);
		const first = await look(moveTo(people, server), server, { viewers });
		compare(`updated (${name})`, people, before, first, announced.update);
		const stopped = await stop(server);
		// Copied only for the comparison: the server goes on with its own.
		compareRows(`updated (${name})`, await storedRows(base(name)), await rowsWrittenBy(newer, home), announcedRows.update);
		const beside = await filesDifferences(base(name), home);
		say(`updated (${name}): uploads, keys and side files compared; ${beside.length ? 'different:' : 'every byte and every value is still there'}`);
		for (const line of beside) { console.log(`    NOT ANNOUNCED: ${line}`); report.findings.push({ title: `updated (${name}): files`, line }); }
		const second = await start(newer, home);
		const again_ = await look(moveTo(people, second), second, { viewers });
		compare(`updated, second start (${name})`, people, first, again_, announced.bySelf);
		report.closed[`${name}: first start of the new version`] = Math.round(server.readyMs);
		report.closed[`${name}: the new version stops`] = Math.round(stopped);
		report.closed[`${name}: second start of the new version`] = Math.round(second.readyMs);
		await stillWorks(`updated (${name})`, moveTo(people, second), second);
		await stop(second);
		await throwAway(home);
	}
}

/** The people go on using the server: every door that writes, once, for those who may. */
async function stillWorks(title, people, server) {
	const { owner, member_01, member_02, guest, bot_helper, bot_news } = people.people;
	const { rooms: R, ids: I } = people;
	const checks = {
		'everybody can type their password': async () => { for (const [name, person] of Object.entries(people.people)) if (!/^(guest|bot)/.test(name) && name !== 'member_08') await new Person(person.name, server).signIn(person.password); },
		'a banned member stays out': async () => assert.notEqual((await new Person(people.people.member_08.name, server).call('/api/auth/login', { method: 'POST', body: { username: people.people.member_08.name, password: 'Made-Up-Password-2026!' } })).status, 200),
		'the sign-ins from before still work': async () => { for (const name of ['owner', 'admin_one', 'member_01', 'member_30', 'guest']) await people.people[name].ok('/api/user/me'); },
		'they can be renewed': async () => { const one = people.people.member_29; await one.post('/api/auth/refresh', { refreshToken: one.refresh }); },
		'a sign-in that was ended stays ended': async () => assert.equal((await Object.assign(new Person('made_up_signed_out', server), { token: I.signedOutToken }).lasting(people.secret).call('/api/user/me')).status, 401),
		'a renewed bot key works and the old one does not': async () => { await bot_news.ok('/api/bot/rooms'); assert.equal((await bot_news.call('/api/bot/rooms', { token: I.oldBotKey })).status, 401); },
		'a bot writes': async () => bot_news.post('/api/bot/send-message', { channel_id: R.lobby, content: 'made-up news after the change' }),
		'members and guests write, live': async () => { for (const person of [member_01, guest]) { await person.connect(); await person.enter(R.lobby); await person.say(R.lobby, 'still here'); } },
		'an encrypted chat goes on': async () => { await member_01.whisper(R.dm_secret, 'still secret'); await member_02.connect(); const last = (await member_02.enter(R.dm_secret)).at(-1); assert.equal(await member_02.unwhisper(R.dm_secret, last.text), 'still secret'); },
		'an AI app that was signed in goes on': async () => { for (const key of ['server_ai', 'project_ai']) { const answer = await people.apps[key].on(server).rpc('tools/list'); assert.ok(answer.result?.tools?.length, `${key}: ${JSON.stringify(answer).slice(0, 200)}`); } },
		'the invite works where people may register, and not where the owner closed that': async () => { const guest_ = new Person('made_up_invited', server); const answer = await guest_.call('/api/auth/register', { method: 'POST', body: { username: guest_.name, password: 'Made-Up-Password-2026!', inviteToken: I.inviteToken } }); assert.equal(answer.status, people.settings ? 403 : 200, JSON.stringify(answer.body)); },
		'wiki, forum and cards take changes': async () => { await member_02.post(`/api/forum/${R.forum}/threads/${I.thread}/posts`, { body: 'after the change' }); await member_01.post(`/api/wiki/${R.wiki}/pages`, { title: 'After the change', body: 'x' }); await member_01.post(`/api/projects/${R.project}/tasks`, { operationId: crypto.randomUUID(), title: 'After', status: 'todo', priority: 'low' }); },
		'a bot whose answers wait for a call has its rooms': async () => bot_helper.ok('/api/bot/rooms')
	};
	const failed = [];
	for (const [name, check] of Object.entries(checks)) await check().catch(error => { failed.push(`${name}: ${error.message.slice(0, 300)}`); });
	for (const person of Object.values(people.people)) person.disconnect();
	say(`${title}: ${Object.keys(checks).length - failed.length} of ${Object.keys(checks).length} things people do go on working`);
	for (const line of failed) { console.log(`    DOES NOT WORK: ${line}`); report.findings.push({ title, does: line }); }
	return failed;
}

/** Eight people write without pause and the server is killed in the middle. Returns what it had accepted. */
async function killWhileWriting(program, home, people) {
	const server = await start(program, home);
	const here = moveTo(people, server);
	const accepted = [];
	const writers = ['member_01', 'member_02', 'member_03', 'member_06', 'member_07', 'admin_one', 'admin_two', 'owner'];
	for (const name of writers) { await here.people[name].connect(); await here.people[name].enter(here.rooms.long); }
	let killed = false;
	const work = writers.map(async name => { for (let at = 0; !killed; at++) { const text = `before the crash ${name} ${at}`; const id = await Promise.race([here.people[name].say(here.rooms.long, text), server.exited]).catch(() => null); if (id) accepted.push({ id, text }); } });
	await pause(2500);
	killed = true;
	await killHard(server);
	await Promise.allSettled(work);
	for (const person of Object.values(here.people)) person.disconnect();
	assert.ok(accepted.length > 50, `the crash came while people were writing (${accepted.length} messages were accepted)`);
	return accepted;
}
/** Asked of the stopped copy: a room shows only its last hundred messages. */
function allThere(title, home, accepted) {
	const lost = notStored(home, accepted);
	say(`${title}: ${accepted.length - lost.length} of ${accepted.length} messages accepted before the crash are there`);
	if (lost.length) report.findings.push({ title, lost: lost.length });
}

// ---------------------------------------------------------------- a crash, a missing snapshot
if (wanted.includes('killed')) {
	const crashed = await copyHome(base('full'), join(root, 'crashed'));
	const accepted = await killWhileWriting(older, crashed, world);
	const before = await picture_(older, crashed, 'old-after-crash', world);
	const home = await copyHome(crashed, join(root, 'new-after-crash'));
	const server = await start(newer, home);
	report.closed['full, killed hard: first start of the new version'] = Math.round(server.readyMs);
	compare('updated after a crash', world, before.seen, await look(moveTo(world, server), server), announced.update);
	await stop(server);
	allThere('updated after a crash', home, accepted);
}
if (wanted.includes('snapshot')) {
	const server = await start(newer, await copyHome(base('full'), join(root, 'no-snapshot')).then(async home => { await rm(`${home}/data/wabidb/projections/snapshot.json`); return home; }));
	report.closed['full, without its snapshot: first start of the new version'] = Math.round(server.readyMs);
	compare('updated without the snapshot', world, await oldPicture('full'), await look(moveTo(world, server), server), announced.update);
	await stop(server);
	if (large) {
		// And everything read again from the log, the longest a start can take.
		const home = await copyHome(base('large'), join(root, 'no-snapshot-large'));
		for (const name of await readdir(`${home}/data/wabidb/projections`)) await rm(`${home}/data/wabidb/projections/${name}`);
		const server = await start(newer, home);
		report.closed['large, everything read again from the log: first start of the new version'] = Math.round(server.readyMs);
		await stop(server);
		compareRows('large, everything read again from the log', await storedRows(base('large')), await rowsWrittenBy(newer, home), announcedRows.update);
		await throwAway(home);
	}
}

// ---------------------------------------------------------------- going back, and forward again
if (wanted.includes('back')) {
	const before = await oldPicture('full');
	// Started once and taken back at once, nothing new used.
	const unused = await copyHome(base('full'), join(root, 'updated-unused'));
	await stop(await start(newer, unused));
	const replay = await copyHome(unused, join(root, 'updated-unused-replay'));
	await rm(`${replay}/data/wabidb/projections/snapshot.json`);
	if (!argument('--quick')) await goBack('at once, before anything new was used', unused, world, before);
	if (!argument('--quick')) await goBack('at once, and the snapshot is missing', replay, world, before);

	const used = await copyHome(base('full'), join(root, 'used'));
	let server = await start(newer, used);
	const people = await useNewVersion(moveTo(world, server), server);
	const withoutAlbums = await copyHome(base('full'), join(root, 'used-without-albums'));
	await stop(server);
	// Read after a restart: a running server still shows fields it does not keep.
	server = await start(newer, used);
	const full = await look(moveTo(people, server), server);
	await stop(server);
	await goBack('after using everything new, clean stop', await copyHome(used, join(root, 'back-clean')), people, full);
	// The same, but the last snapshot was written because nobody was connected at the stop.
	const quiet = await copyHome(used, join(root, 'back-quiet'));
	await settle(newer, quiet);
	await goBack('after using everything new, stopped with nobody connected', quiet, people, full);
	const crashed = await copyHome(used, join(root, 'back-crashed'));
	const accepted = await killWhileWriting(newer, crashed, people);
	await goBack('after using everything new, killed hard', crashed, people, undefined, accepted);
	// Without the one kind of record the old version cannot read (docs: album items).
	server = await start(newer, withoutAlbums);
	const others = await useNewVersion(moveTo(world, server), server, { albumItems: false });
	await stop(server);
	server = await start(newer, withoutAlbums);
	const pictureOfOthers = await look(moveTo(others, server), server);
	await stop(server);
	await goBack('after using everything new except new pictures in albums', withoutAlbums, others, pictureOfOthers);
	const chat = await copyHome(base('full'), join(root, 'only-chat'));
	const since = await killWhileWriting(newer, chat, world);
	await goBack('after nothing but chat, killed hard', chat, world, undefined, since);

	async function goBack(title, home, who, seen, accepted_) {
		seen ??= (await picture_(newer, home, 'before-going-back', who)).seen;
		const files = await fingerprints(`${home}/data`);
		const server = await open(older, home);
		if (server.refusal) {
			say(`BACK ${title}: the old version does not start.\n    ${server.refusal.split('\n').join('\n    ').slice(0, 1200)}`);
			report.back[title] = { starts: false, words: server.refusal };
			const changed = Object.entries(await fingerprints(`${home}/data`)).filter(([name, print]) => files[name] !== print).map(([name]) => name);
			console.log(`    files it changed all the same: ${changed.join(', ') || 'none'}`);
		} else {
			const here = moveTo(who, server);
			const now = await look(here, server);
			report.back[title] = { starts: true, seconds: Math.round(server.readyMs) / 1000 };
			say(`BACK ${title}: the old version starts after ${Math.round(server.readyMs)} ms`);
			compare(`back ${title}`, who, seen, now, seen === before ? announced.bySelf : announced.back);
			await stop(server);
			if (accepted_) allThere(`back ${title}`, home, accepted_);
		}
		// Forward again, as it was left. (Reading changes nothing, so the pictures can be compared.)
		const again = await copyHome(home, `${home}-forward`);
		const forward = await start(newer, again);
		say(`FORWARD again ${title}: starts after ${Math.round(forward.readyMs)} ms`);
		const now = await look(moveTo(who, forward), forward);
		compare(`forward again ${title}`, who, seen, now, seen === before ? announced.update : announced.bySelf);
		await stop(forward);
		if (accepted_) allThere(`forward again ${title}`, again, accepted_);
		await throwAway(again);
		if (!server.refusal) {
			// And after people went on using the old version for a while.
			const before_ = await rowsWrittenBy(older, home);
			const busy = await start(older, home);
			await stillWorks(`back ${title}`, moveTo(who, busy), busy);
			await stop(busy);
			const gone = Object.entries(storedDifferences(before_, await rowsWrittenBy(newer, home))).filter(([, sorts]) => sorts.gone.length).map(([table, sorts]) => `${sorts.gone.length} of ${table}, such as ${sorts.gone[0]}`);
			say(`FORWARD again ${title}, after the old version was used: starts; rows gone: ${gone.join('; ') || 'none'}`);
			for (const line of gone) report.findings.push({ title: `forward again ${title}: rows gone`, line });
		}
		await throwAway(home);
	}
}

// ---------------------------------------------------------------- the documented way back: the backup
if (wanted.includes('restore')) {
	const { rehearseRestore } = await import('./restore.mjs');
	await rehearseRestore({ root, base: base('full'), world, older, newer, say, report, look, compare, moveTo, announced, before: await oldPicture('full'), tool: argument('--old-tool') });
}

// ---------------------------------------------------------------- the files beside the database
if (wanted.includes('files')) {
	const names = (await readdir(`${base('full')}/data`)).filter(name => /\.jsonl?$/.test(name)).sort();
	say(`files beside the database: ${names.join(', ')}`);
	const whole = (await picture_(newer, base('full'), 'new-reference', world)).seen;
	for (const name of names) {
		const home = await copyHome(base('full'), join(root, `without-${name}`));
		await rm(`${home}/data/${name}`);
		const server = await open(newer, home);
		if (server.refusal) { report.files[name] = { missing: 'does not start', words: server.refusal.slice(0, 400) }; console.log(`    without ${name}: does not start: ${server.refusal.split('\n').pop().slice(0, 300)}`); }
		else {
			const now = await look(moveTo(world, server), server, { viewers: ['owner', 'member_01', 'member_05', 'bot_helper', 'nobody'] });
			const rows = grouped(named(differences(Object.fromEntries(Object.entries(whole).filter(([who]) => now[who])), now), world).filter(entry => !announced.bySelf.some(rule => rule.applies(entry, world))));
			report.files[name] = { missing: 'starts', differences: rows.length, examples: rows.slice(0, 6).map(row => `${row.door} ${row.where}: ${short(row.was)} -> ${short(row.now)}`) };
			console.log(`    without ${name}: starts; ${rows.length} kinds of answer are different, such as ${rows.slice(0, 3).map(row => `${row.door} ${row.where}`).join('; ')}`);
			await stop(server);
		}
		await throwAway(home);
	}
}

// ---------------------------------------------------------------- keys kept outside the data
if (wanted.includes('secrets')) {
	const keys = { WABIDB_ROOT_KEY: newSecret(), WABI_JWT_KEY: newSecret() };
	const home = join(root, 'keys-outside');
	const server = await start(older, home, { env: keys });
	const owner = await new Person('made_up_owner', server).register();
	const room = await owner.post('/api/channels', { name: 'room', channel_type: 'text' });
	await owner.connect(); await owner.enter(room.id ?? room.channel.id);
	const id = await owner.say(room.id ?? room.channel.id, 'kept with a key from outside');
	owner.disconnect(); await stop(server);
	for (const [title, env] of [['with both keys', keys], ['without the sign-in key', { WABIDB_ROOT_KEY: keys.WABIDB_ROOT_KEY }], ['without the root key', { WABI_JWT_KEY: keys.WABI_JWT_KEY }], ['with another root key', { ...keys, WABIDB_ROOT_KEY: newSecret() }]]) {
		const copy = await copyHome(home, join(root, 'keys-try'));
		const next = await open(newer, copy, { env });
		if (next.refusal) { console.log(`    ${title}: does not start: ${next.refusal.slice(-400)}`); report.files[title] = next.refusal.slice(-400); }
		else {
			const same = owner.on(next);
			const signedIn = (await same.call('/api/user/me')).status;
			if (signedIn !== 200) await same.signIn();
			await same.connect();
			const found = (await same.enter(room.id ?? room.channel.id)).some(message => message.id === id);
			same.disconnect(); await stop(next);
			report.files[title] = `starts; sign-in from before: ${signedIn}; the message is there: ${found}`;
			console.log(`    ${title}: ${report.files[title]}`);
		}
		await throwAway(copy);
	}
}

say('how long the server is closed, in milliseconds:');
for (const [title, ms] of Object.entries(report.closed)) console.log(`    ${String(ms).padStart(7)}  ${title}`);
if (argument('--report')) await writeFile(argument('--report'), JSON.stringify(report, null, '\t'));
say(`${report.findings.length} findings that no document announces. Everything is in ${root}`);
if (report.findings.length) process.exitCode = 1;
