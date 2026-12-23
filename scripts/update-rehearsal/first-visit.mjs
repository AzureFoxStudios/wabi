// The first visit in a browser with an empty cache, on a slowed line, both
// versions by turns: how many files, how many bytes, and how long until one
// can type. Local servers only. See README.md.
//
//   node scripts/update-rehearsal/first-visit.mjs --old OLD_SERVER --new NEW_SERVER [--rounds 5]
import { createRequire } from 'node:module';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Person } from './client.mjs';
import { room } from './fill.mjs';
import { argument, start, stop, throwAway, twoPrograms, workFolder } from './server.mjs';
import { judge, median } from './statistics.mjs';

let chromium;
try { ({ chromium } = createRequire(new URL('../../frontend/package.json', import.meta.url))('playwright')); await (await chromium.launch()).close(); } catch { ({ chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE ?? 'playwright')); }

const [older, newer] = await twoPrograms('Usage: node scripts/update-rehearsal/first-visit.mjs --old OLD_SERVER --new NEW_SERVER');
const programs = { old: older, new: newer }, rounds = Number(argument('--rounds') ?? 5);
// A middling phone line: 4 megabits down, 1 up, 80 ms there and back.
const LINE = { offline: false, downloadThroughput: 4e6 / 8, uploadThroughput: 1e6 / 8, latency: 80 };
const root = await workFolder('wabi-first-visit-');
const asked = {}, results = {}, note = (name, version, value) => { const entry = results[name] ??= { old: [], new: [] }; entry[version].push({ middle: value }); };

/** Opens a page in a browser that was never here, and waits until this field takes typed text. */
async function visit(browser, origin, field, prepare) {
	const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
	const page = await context.newPage();
	const line = await context.newCDPSession(page);
	await line.send('Network.enable'); await line.send('Network.emulateNetworkConditions', LINE);
	const count = { files: 0, bytes: 0 }, kinds = {};
	line.on('Network.responseReceived', ({ response }) => { const path = new URL(response.url).pathname; const kind = path.startsWith('/_app/') ? `built files, .${path.split('.').pop()}` : path.replace(/(ch|msg)_\w+|\d{2,}|[0-9a-f-]{32,}/g, '*'); kinds[kind] = (kinds[kind] ?? 0) + 1; });
	line.on('Network.loadingFinished', event => { count.files++; count.bytes += event.encodedDataLength; });
	if (prepare) await page.addInitScript(prepare.script, prepare.with);
	const from = performance.now();
	await page.goto(origin, { waitUntil: 'commit' });
	const input = page.locator(field).first();
	await input.waitFor({ state: 'visible', timeout: 90_000 });
	await input.fill('typed', { timeout: 90_000 });
	const ms = performance.now() - from, until = { ...count };
	// What still loads behind: counted when nothing has arrived for a second and a half.
	for (let last = -1, still = 0; still < 6; await page.waitForTimeout(250)) { still = count.files === last ? still + 1 : 0; last = count.files; }
	await context.close();
	return { ms, until, whole: count, kinds };
}

const browser = await chromium.launch();
const servers = {};
for (const version of ['old', 'new']) {
	const home = join(root, version), server = await start(programs[version], home);
	const owner = await new Person('made_up_owner', server).register();
	const lobby = await room(owner, 'lobby'); await owner.put(`/api/channels/${lobby}/retention`, { retention: 'forever' });
	const member = await new Person('made_up_member', server).register();
	await member.post(`/api/channels/${lobby}/join`);
	await member.connect(); await member.enter(lobby); for (let at = 0; at < 60; at++) await member.say(lobby, `made-up message ${at}`); member.disconnect();
	servers[version] = { server, member, lobby };
}
/** Leaves the browser as the sign-in page does (frontend/scripts/signed-in-page.mjs). */
const signedIn = {
	script: ({ origin, token, refresh, name, id }) => {
		if (sessionStorage.getItem('made-up-seeded')) return;
		sessionStorage.setItem('made-up-seeded', '1');
		const scope = encodeURIComponent(origin);
		sessionStorage.setItem(`wabi_auth_token:${scope}`, token); sessionStorage.setItem(`wabi_refresh_token:${scope}`, refresh);
		localStorage.setItem(`wabi_username:${scope}`, name); localStorage.setItem(`wabi_db_user_id:${scope}`, String(id)); localStorage.setItem('wabi_has_logged_in', 'true');
	}
};
for (let at = 0; at < rounds; at++) for (const version of at % 2 ? ['new', 'old'] : ['old', 'new']) {
	const { server, member } = servers[version];
	const door = await visit(browser, server.origin, '.login-auth-panel input');
	const inside = await visit(browser, `${server.origin}${argument('--path') ?? '/'}`, '.composer__input', { ...signedIn, with: { origin: server.origin, token: member.token, refresh: member.refresh, name: member.name, id: member.id } });
	for (const [title, seen] of [['sign-in page', door], ['signed in, message field', inside]]) {
		note(`${title}: ms until one can type`, version, seen.ms);
		note(`${title}: files until then`, version, seen.until.files); note(`${title}: kB until then`, version, seen.until.bytes / 1000);
		note(`${title}: files in all`, version, seen.whole.files); note(`${title}: kB in all`, version, seen.whole.bytes / 1000);
	}
	asked[version] = inside.kinds;
	console.log(`round ${at + 1}, ${version}: sign-in page ${door.ms.toFixed(0)} ms, message field ${inside.ms.toFixed(0)} ms`);
}
await browser.close();
for (const { server } of Object.values(servers)) await stop(server);
console.log('\n| First visit | old (rounds) | new (rounds) | verdict |\n|---|---|---|---|');
for (const [name, entry] of Object.entries(results)) {
	const side = list => { const all = list.map(one => one.middle); return `${median(all).toFixed(0)} (${Math.min(...all).toFixed(0)}–${Math.max(...all).toFixed(0)})`; };
	console.log(`| ${name} | ${side(entry.old)} | ${side(entry.new)} | ${judge(entry)} |`);
}
console.log('\nWhat a signed-in first visit asks for more or less often (old -> new):');
for (const kind of new Set([...Object.keys(asked.old), ...Object.keys(asked.new)])) if (asked.old[kind] !== asked.new[kind]) console.log(`    ${asked.old[kind] ?? 0} -> ${asked.new[kind] ?? 0}  ${kind}`);
if (argument('--report')) await writeFile(argument('--report'), JSON.stringify(results, null, '\t'));
await throwAway(root);

