// Is the new version slower? Both programs, the same made-up data, the same
// machine, one round of each by turns. See README.md.
//
//   node scripts/update-rehearsal/speed.mjs --old OLD_SERVER --new NEW_SERVER
//
// Optional: --rounds 7, --messages 100000, --members 500, --keep FOLDER,
// --only write20,write500,... , --long 600 (seconds of use before the memory
// is read a second time; 0 leaves it out), --report FILE.json
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Person, once, pause, together } from './client.mjs';
import { by, moveTo, picture, resumable, room } from './fill.mjs';
import { argument, copyHome, start, stop, throwAway, twoPrograms, workFolder } from './server.mjs';
import { judge, median, quantile } from './statistics.mjs';
import { load, save } from './world.mjs';

const [older, newer] = await twoPrograms('Usage: node scripts/update-rehearsal/speed.mjs --old OLD_SERVER --new NEW_SERVER');
const rounds = Number(argument('--rounds') ?? 7), members = Number(argument('--members') ?? 500), messages = Number(argument('--messages') ?? 100_000);
const long = Number(argument('--long') ?? 0);
const root = await workFolder('wabi-update-speed-');
const clock = performance.now();
const say = text => console.log(`[${((performance.now() - clock) / 1000).toFixed(0).padStart(4)} s] ${text}`);
const only = argument('--only')?.split(',');
const pair = ['old', 'new'], programs = { old: older, new: newer };

/** The same community for both: written once, by the old version. */
async function community() {
	const home = join(argument('--keep') ?? root, 'base-speed');
	if (existsSync(`${home}/world.json`)) return { home, world: await load(home) };
	await mkdir(home, { recursive: true });
	const server = await start(older, home);
	const world = { people: {}, rooms: {}, ids: {}, files: {}, apps: {} };
	const owner = world.people.owner = await new Person('made_up_owner', server).register();
	const admin = world.people.admin = await new Person('made_up_admin', server).register();
	await owner.connect();
	await owner.ask('assign-role', { targetUserId: admin.id, roleName: 'admin', stepupToken: (await owner.proven())['X-Stepup-Token'] }, 'assign-role-success', undefined, 'assign-role-error');
	say(`${members} members`);
	await together(Array.from({ length: members }, (_, at) => at), 6, async at => { world.people[`m${at}`] = await new Person(`made_up_member_${at}`, server).register(); });
	say('300 rooms');
	const R = world.rooms;
	for (const [name, type] of [['twenty', 'text'], ['crowd', 'text'], ['long', 'text'], ['ai', 'text'], ['gallery', 'gallery'], ['gated', 'text']]) { R[name] = await room(owner, name, type); if (type === 'text') await owner.put(`/api/channels/${R[name]}/retention`, { retention: 'forever' }); }
	await together(Array.from({ length: 294 }, (_, at) => at), 4, async at => { R[`r${at}`] = await room(owner, `room ${at}`, 'text'); });
	for (let at = 0; at < 60; at++) if (at % 2) await owner.put(`/api/server-center/channel-gates/${R[`r${at}`]}`, { minRole: at % 4 === 1 ? 'admin' : 'member' });
	const all = Object.entries(world.people).filter(([name]) => name.startsWith('m')).map(([, person]) => person);
	await together(all, 8, async (person, at) => { for (const name of ['crowd', 'gallery', 'gated', ...(at < 20 ? ['twenty', 'long', 'ai'] : [])]) await person.post(`/api/channels/${R[name]}/join`); });
	say('60 pictures');
	world.ids.pictures = [];
	for (let at = 0; at < 60; at++) { const { fileUrl } = await resumable(world.people.m0, R.gallery, `p${at}.png`, 'image/png', picture(at, 200)); const url = fileUrl.replace(/^https?:\/\/[^/]+/, ''); world.ids.pictures.push(url); await world.people.m0.post(`/api/gallery/${R.gallery}/works`, { title: `Picture ${at}`, caption: '', attachmentUrl: url, mimeType: 'image/png', category: 'sketch', isWip: false }); }
	for (const name of ['bot_a', 'bot_b']) { const made = await owner.provenPost('/api/bot/create', { username: `made_up_${name}` }); const bot = world.people[name] = Object.assign(new Person(`made_up_${name}`, server), { token: made.botToken, id: made.botUserId, bot: true }); await owner.provenPost('/api/bot/channel-access', { botUserId: bot.id, channelId: R.ai, allow: true }); }
	await owner.put(`/api/server-center/ai-spaces/${R.ai}`, { mode: 'ai' });
	say(`${messages} messages`);
	const writers = all.slice(0, 8); let written = 0;
	for (const person of writers) { await person.connect(); await person.enter(R.long); }
	await Promise.all(writers.map(async person => { while (written < messages) { const at = written++; await person.say(R.long, `message ${at} ${'made-up words '.repeat(1 + at % 9)}`); } }));
	for (const person of Object.values(world.people)) person.disconnect();
	await stop(server); await save(world, home);
	return { home, world };
}

const now = () => performance.now();
const timed = async job => { const from = now(); await job(); return now() - from; };
const repeat = async (times, job) => { const list = []; for (let at = 0; at < times; at++) list.push(await timed(() => job(at))); return list; };
const memory = async server => Number(/VmRSS:\s+(\d+)/.exec(await readFile(`/proc/${server.child.pid}/status`, 'utf8'))[1]) / 1024;
const crowd = world => Object.entries(world.people).filter(([name]) => /^m\d+$/.test(name)).map(([, person]) => person);

/** From the moment somebody presses Enter until the last-connected other member has the message. */
async function arrival(room, writers, reader, seconds, count) {
	const list = [], sent = new Map();
	const hear = ({ message }) => { const from = sent.get(message.text); if (from) { list.push(now() - from); sent.delete(message.text); } };
	reader.socket.on('message', hear);
	let on = true;
	const from = now();
	const work = Promise.all(writers.map(async (person, who) => { for (let at = 0; on && (!count || at < count); at++) { const text = `${room.slice(0, 8)} ${who} ${at} ${from}`; sent.set(text, now()); await person.say(room, text); } }));
	if (!count) { await pause(seconds * 1000); on = false; }
	await work;
	const took = (now() - from) / 1000;
	for (let wait = 0; sent.size && wait < 100; wait++) await pause(20);
	assert.equal(sent.size, 0, 'every message arrived');
	reader.socket.off('message', hear);
	return { list, rate: list.length / took };
}
async function connected(people, job) {
	await together(people, 20, async person => { if (!person.socket) await person.connect(); });
	try { return await job(); } finally { for (const person of people) person.disconnect(); await pause(200); }
}

/** One round: everything that is measured on one running server. Every entry is a list of milliseconds. */
async function round(version, server, world, out) {
	const { rooms: R, ids: I } = world, owner = by(world, 'owner'), admin = by(world, 'admin'), people = crowd(world);
	const does = name => !only || only.includes(name);
	const enterAll = (list, id) => together(list, 20, person => person.enter(id));
	if (does('memory')) out('memory after the start, MB', [await memory(server)]);
	if (does('connect')) out('connecting, until the first picture', await repeat(40, async at => { await people[at].connect(); people[at].disconnect(); }));
	if (does('rooms')) {
		out('room list of 300 rooms, member', await repeat(60, () => people[3].ok('/api/channels')));
		out('room list of 300 rooms, admin', await repeat(60, () => admin.ok('/api/channels')));
	}
	if (does('load')) await connected([people[0]], async () => {
		await people[0].enter(R.long);
		let asked = 0;
		out('loading 50 messages', await repeat(150, () => { const requestId = `h${asked++}`; return people[0].ask('load-history', { channelId: R.long, limit: 50, requestId }, 'history-loaded', value => value.requestId === requestId); }));
		out('opening a room', await repeat(60, () => people[0].enter(R.long)));
	});
	if (does('write20')) await connected(people.slice(0, 20), async () => {
		await enterAll(people.slice(0, 20), R.twenty);
		await arrival(R.twenty, [people[0]], people[19], 0, 40);
		out('20 members, one writer: message appears', (await arrival(R.twenty, [people[0]], people[19], 0, 400)).list);
		const eight = await arrival(R.twenty, people.slice(0, 8), people[19], 4);
		out('20 members, eight writers: message appears', eight.list); out('20 members, eight writers: messages a second', [eight.rate], true);
	});
	if (does('write500')) await connected(people, async () => {
		await enterAll(people, R.crowd);
		await arrival(R.crowd, [people[0]], people.at(-1), 0, 10);
		out(`${people.length} members, one writer: message appears`, (await arrival(R.crowd, [people[0]], people.at(-1), 0, 100)).list);
		const eight = await arrival(R.crowd, people.slice(0, 8), people.at(-1), 5);
		out(`${people.length} members, eight writers: message appears`, eight.list); out(`${people.length} members, eight writers: messages a second`, [eight.rate], true);
	});
	if (does('files')) {
		const url = I.pictures[0], name = url.split('/').pop();
		const get = async address => { const answer = await fetch(server.origin + address); assert.equal(answer.status, 200); await answer.arrayBuffer(); };
		await repeat(20, () => get(url));
		out('one picture, plain address', await repeat(200, () => get(url)));
		const reader = people[5];
		const sign = async names => { let answer = await reader.post('/api/upload/links', { names }); if (answer.needsRefresh) { const fresh = await reader.post('/api/auth/refresh', { refreshToken: reader.refresh }); reader.token = fresh.accessToken; answer = await reader.post('/api/upload/links', { names }); } return names.map(entry => answer.links[entry].url.replace(/^https?:\/\/[^/]+/, '')); };
		const signs = version === 'new';
		// The old version has no links: its plain address is what the signed link stands against.
		const link = signs ? (await sign([name]))[0] : url;
		out('one picture, signed link (old: plain address)', await repeat(200, () => get(link)));
		if (signs) out('making links for 60 pictures', await repeat(20, () => sign(I.pictures.map(entry => entry.split('/').pop()))));
		out('a gallery of 60 pictures', await repeat(15, async () => {
			await reader.ok(`/api/gallery/${R.gallery}/works`);
			const addresses = signs ? await sign(I.pictures.map(entry => entry.split('/').pop())) : I.pictures;
			await together(addresses, 6, get);
		}));
	}
	if (does('changes')) {
		const here = people.slice(0, 200), watcher = here[100];
		await connected([owner, ...here], async () => {
			await enterAll([owner, ...here], R.crowd);
			const proof = (await owner.proven())['X-Stepup-Token'];
			const role = roleName => owner.ask('assign-role', { targetUserId: here[7].id, roleName, stepupToken: proof }, 'assign-role-success', undefined, 'assign-role-error');
			out('200 connected: a role changes', await repeat(10, at => role(at % 2 ? 'member' : 'moderator')));
			out('200 connected: a room gate is raised or lowered', await repeat(10, at => owner.put(`/api/server-center/channel-gates/${R.gated}`, { minRole: at % 2 ? null : 'admin' })));
			const bans = [], lifts = [];
			for (let at = 0; at < 6; at++) {
				bans.push(await timed(() => owner.ask('admin-ban-user', { requestId: `b${at}`, targetUserId: here[150 + at].id, reason: 'made up' }, 'admin-ban-success', value => value.requestId === `b${at}`, 'admin-ban-error')));
				lifts.push(await timed(() => owner.ask('admin-unban-user', { requestId: `u${at}`, targetUserId: here[150 + at].id }, 'admin-unban-success', undefined, 'admin-unban-error')));
			}
			out('200 connected: somebody is banned', bans); out('200 connected: a ban is lifted', lifts);
			// What everybody else notices: messages while these changes are made.
			let on = true;
			const changing = (async () => { for (let at = 0; on; at++) { await role(at % 2 ? 'member' : 'moderator'); await owner.put(`/api/server-center/channel-gates/${R.gated}`, { minRole: at % 2 ? null : 'admin' }); } await owner.put(`/api/server-center/channel-gates/${R.gated}`, { minRole: null }); await role('member'); })();
			out('200 connected: message appears while roles and gates change', (await arrival(R.crowd, [here[0]], watcher, 0, 100)).list);
			on = false; await changing;
		});
		await together(here.slice(150, 156), 6, person => person.signIn());
	}
	if (version === 'new' && does('new')) {
		out('new only: Rules overview', await repeat(30, () => owner.ok('/api/admin/server-rules')));
		await myAi(server, world, out);
		await twoBots(world, out);
	}
}

async function myAi(server, world, out) {
	const keeper = crowd(world)[9], owner = by(world, 'owner');
	const mine = await keeper.ok('/api/bot/member-ai/mine');
	let bot = JSON.stringify(mine).match(/"botUserId":(\d+)/)?.[1];
	if (!bot) { const { requestId } = await keeper.post('/api/bot/member-ai/request', { username: 'made_up_own_ai', note: '' }); bot = (await owner.provenPost('/api/bot/member-ai/approve', { requestId })).botUserId; }
	out('new only: room list of My AI, 300 rooms', await repeat(20, () => keeper.ok(`/api/bot/member-ai/rooms?botUserId=${bot}`)));
}

/** A person calls one AI, and the two answer each other until Wabi ends it. */
async function twoBots(world, out) {
	const { bot_a, bot_b } = world.people, R = world.rooms, person = crowd(world)[10];
	await connected([person], async () => {
		await person.enter(R.ai);
		const list = [], lengths = [];
		for (let talk = 0; talk < 3; talk++) {
			let last = await person.say(R.ai, `@${bot_a.name} begin ${talk}`), speaker = bot_a, other = bot_b, answers = 0;
			for (; answers < 40; answers++) {
				const text = `@${other.name} answer ${talk}-${answers}`;
				const heard = once(person.socket, 'message', ({ message }) => message.text === text, 5);
				heard.catch(() => {});
				const from = now();
				const answer = await speaker.call('/api/bot/send-message', { method: 'POST', body: { channel_id: R.ai, content: text, replyTo: last } });
				if (answer.status >= 300) break;
				await heard; list.push(now() - from);
				last = answer.body.messageId ?? answer.body.message_id ?? answer.body.id; [speaker, other] = [other, speaker];
			}
			lengths.push(answers);
			await pause(200);
		}
		assert.ok(list.length > 3, `the two AIs answered each other (${lengths.join(', ')} answers)`);
		assert.ok(Math.max(...lengths) < 40, 'Wabi ends the talk');
		say(`two AIs answered each other ${lengths.join(', ')} times before Wabi ended it`);
		out('new only: an AI answers an AI, until a person sees it', list);
	});
}

const { home, world } = await community();
const results = {};
for (let at = 0; at < rounds; at++) {
	for (const version of at % 2 ? [...pair].reverse() : pair) {
		const here = await copyHome(home, join(root, version));
		const server = await start(programs[version], here);
		const out = (name, list, higherIsBetter) => { const entry = results[name] ??= { old: [], new: [], higherIsBetter }; entry[version].push({ middle: median(list), slow: quantile(list, 0.95), count: list.length }); };
		if (!only || only.includes('start')) {
			// The first start after an update is in the rehearsal; this is every later one.
			await stop(server);
			const again = await start(programs[version], here);
			out('start with everything, until ready', [again.readyMs]);
			await round(version, again, moveTo(world, again), out); await stop(again);
		} else { await round(version, server, moveTo(world, server), out); await stop(server); }
		await throwAway(here);
		say(`round ${at + 1} of ${rounds}: ${version} done`);
	}
}

/** Ten minutes of ordinary use: people come and go, write, read back and look at pictures. */
async function use(version, seconds) {
	const here = await copyHome(home, join(root, `long-${version}`));
	const server = await start(programs[version], here);
	const mine = moveTo(world, server), people = crowd(mine), { rooms: R } = mine;
	const out = [await memory(server)];
	const until = now() + seconds * 1000;
	let written = 0, at = 0;
	await together(people.slice(0, 60), 10, async person => { await person.connect(); await person.enter(R.crowd); });
	await Promise.all([
		...people.slice(0, 4).map(async person => { while (now() < until) { await person.say(R.crowd, `use ${written++}`); await pause(20); } }),
		(async () => { while (now() < until) { const person = people[60 + at++ % 200]; await person.connect(); await person.enter(R.crowd); person.disconnect(); await pause(50); } })(),
		(async () => { while (now() < until) { const person = people[at % 60]; await person.ok('/api/channels'); await person.ok(`/api/gallery/${R.gallery}/works`); await (await fetch(server.origin + mine.ids.pictures[at % 60])).arrayBuffer(); await pause(100); } })()
	]);
	for (const person of people) person.disconnect();
	out.push(await memory(server));
	await stop(server); await throwAway(here);
	return { version, start: out[0], after: out[1], written };
}
const memories = [];
if (long) for (const version of pair) { memories.push(await use(version, long)); say(`${long} s of use, ${version}: ${memories.at(-1).start.toFixed(0)} MB after the start, ${memories.at(-1).after.toFixed(0)} MB after ${memories.at(-1).written} more messages`); }

const digits = value => value === undefined ? '' : value >= 100 ? value.toFixed(0) : value.toFixed(2);
console.log('\n| What | old: middle (slow end) | new: middle (slow end) | spread of the rounds, old / new | middle | slow end |\n|---|---|---|---|---|---|');
for (const [name, entry] of Object.entries(results)) {
	const side = version => entry[version].length ? `${digits(median(entry[version].map(one => one.middle)))} (${digits(median(entry[version].map(one => one.slow)))})` : 'does not exist';
	const range = version => entry[version].length ? `${digits(Math.min(...entry[version].map(one => one.middle)))}–${digits(Math.max(...entry[version].map(one => one.middle)))}` : '—';
	console.log(`| ${name} | ${side('old')} | ${side('new')} | ${range('old')} / ${range('new')} | ${judge(entry)} | ${judge(entry, 'slow')} |`);
}
if (argument('--report')) await writeFile(argument('--report'), JSON.stringify({ rounds, members, messages, results, memories }, null, '\t'));
await throwAway(argument('--keep') ? root : join(root, 'base-speed'));
