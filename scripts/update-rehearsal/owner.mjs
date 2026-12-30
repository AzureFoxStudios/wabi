// Who owns the server: recovery codes, used and unused, and a handover, in the
// old version, after the update, and back. A small server of its own, because
// each of these signs everybody out.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { Person } from './client.mjs';
import { idOf } from './fill.mjs';
import { copyHome, open, start, stop } from './server.mjs';
import { goBackToTheLog } from './stored.mjs';

const NEW_PASSWORD = 'Recovered-Made-Up-2026!';
const recover = (server, body) => new Person('nobody', server).call('/api/auth/recover', { method: 'POST', body });
/** Signs in again, because the last step signed everybody out. */
const back = async (name, server, password) => { const person = new Person(name, server); if (password) person.password = password; return person.signIn(password); };

/** In OLD: two owners after each other, each with codes, one code of each used. */
export async function fillOwner(program, home) {
	const server = await start(program, home);
	const first = await new Person('made_up_first', server).register(), second = await new Person('made_up_second', server).register(), third = await new Person('made_up_third', server).register();
	const bot = await first.provenPost('/api/bot/create', { username: 'made_up_key_bot' });
	const invite = await first.post('/api/invites', { expiresInHours: 48 });
	const codesOfFirst = (await first.provenPost('/api/admin/recovery-codes', {})).codes;
	assert.equal((await recover(server, { code: codesOfFirst[0], userId: first.id })).status, 200, 'a code gives the server back in the old version');
	const again = await back('made_up_first', server);
	await again.provenPost('/api/admin/transfer-ownership', { userId: second.id });
	const owner = await back('made_up_second', server);
	const codesOfSecond = (await owner.provenPost('/api/admin/recovery-codes', {})).codes;
	await stop(server);
	return { first: first.id, second: second.id, third: third.id, bot: Number(bot.botUserId), invite: idOf(invite, 'invite'), codesOfFirst, codesOfSecond };
}

/** What has to hold with NEW on the data the old version left. Changes nothing but sign-ins. */
export async function asLeftByOld(world, server) {
	const wrong = [], check = async (what, job) => { try { await job(); } catch (error) { wrong.push(`${what}: ${error.message.split('\n')[0]}`); } };
	await check('the second owner still owns the server, with five unused codes', async () => { const owner = await back('made_up_second', server); const codes = await owner.ok('/api/admin/recovery-codes'); assert.equal(codes.unused, 5, JSON.stringify(codes)); world.heldByFormer = codes.heldByFormerOwners; });
	await check('the first owner does not', async () => { const former = await back('made_up_first', server); assert.equal((await former.call('/api/admin/recovery-codes')).status, 403); });
	await check('a used code stays used', async () => assert.equal((await recover(server, { code: world.codesOfFirst[0], userId: world.first })).status, 401));
	return wrong;
}

/** The new things: a code that sets a password, a handover that ends what the former owner left. */
export async function useOwner(world, server) {
	const answer = await recover(server, { code: world.codesOfSecond[0], userId: world.second, newPassword: NEW_PASSWORD });
	assert.equal(answer.status, 200, `a code from before the update still works: ${JSON.stringify(answer.body)}`);
	assert.equal((await recover(server, { code: world.codesOfSecond[0], userId: world.second })).status, 401, 'and only once');
	const owner = await back('made_up_second', server, NEW_PASSWORD);
	const invite = await owner.post('/api/invites', { expiresInHours: 48 });
	await owner.provenPost('/api/admin/transfer-ownership', { userId: world.third });
	const next = await back('made_up_third', server);
	const keys = await next.ok('/api/bot/keys-after-handover');
	assert.ok(JSON.stringify(keys).includes(String(world.bot)), `the new owner hears which bot has an old key: ${JSON.stringify(keys)}`);
	world.codesOfThird = (await next.provenPost('/api/admin/recovery-codes', {})).codes;
	return { ...world, inviteOfSecond: idOf(invite, 'invite') };
}

/** After `useOwner`, with either version. */
export async function asLeftByNew(world, server) {
	const wrong = [], check = async (what, job) => { try { await job(); } catch (error) { wrong.push(`${what}: ${error.message.split('\n')[0]}`); } };
	await check('the third owner owns the server', async () => { const owner = await back('made_up_third', server); await owner.provenPost('/api/bot/rotate', { botUserId: world.bot }); });
	await check('the second one does not, and signs in with the password the code set', async () => { const former = await back('made_up_second', server, NEW_PASSWORD); assert.ok((await former.call('/api/bot/rotate', { method: 'POST', headers: await former.proven(), body: { botUserId: world.bot } })).status >= 400); });
	await check('used codes stay used', async () => { for (const [code, userId] of [[world.codesOfFirst[0], world.first], [world.codesOfSecond[0], world.second]]) assert.equal((await recover(server, { code, userId })).status, 401); });
	await check('the invites of the former owner have ended', async () => { const owner = await back('made_up_third', server); const { invites } = await owner.ok('/api/invites'); assert.equal(invites.find(({ id }) => id === world.inviteOfSecond)?.revoked, true, JSON.stringify(invites).slice(0, 400)); });
	// Handed over in the old version, which ended nothing: the new owner has to look at this list once.
	await check('an invite from before an older handover is still open', async () => { const owner = await back('made_up_third', server); assert.equal((await owner.ok('/api/invites')).invites.find(({ id }) => id === world.invite)?.revoked, false); });
	return wrong;
}

export async function rehearseOwner({ root, older, newer, say, report, spoil }) {
	const home = join(root, 'owner'), tell = (title, wrong) => { say(`${title}: ${wrong.length ? `${wrong.length} things are wrong` : 'as it has to be'}`); for (const line of wrong) { console.log(`    NOT AS IT HAS TO BE: ${line}`); report.findings.push({ title, line }); } };
	const world = await fillOwner(older, home);
	if (spoil) say(`SPOILED ON PURPOSE: ${await spoil(home, world)}`);
	let server = await start(newer, home);
	tell('the owner after the update', await asLeftByOld(world, server));
	say(`codes of former owners that still open the server: ${world.heldByFormer}`);
	const later = await useOwner(world, server);
	await stop(server);
	const kept = await copyHome(home, join(root, 'owner-kept'));
	await goBackToTheLog(newer, home);
	server = await open(older, home);
	if (server.refusal) { report.findings.push({ title: 'the owner, going back', line: server.refusal }); console.log(`    DOES NOT START: ${server.refusal}`); return; }
	tell('the owner after going back', await asLeftByNew(later, server));
	assert.equal((await recover(server, { code: later.codesOfThird[0], userId: later.third })).status, 200, 'the old version takes a code the new one made');
	await stop(server);
	server = await start(newer, home);
	// asLeftByNew gave the bot a new key in the old version, which knows nothing of the note about old keys.
	const old = await (await back('made_up_third', server)).ok('/api/bot/keys-after-handover');
	if (JSON.stringify(old).includes(String(later.bot))) tell('a bot key renewed in the old version', [`it is still called an old key: ${JSON.stringify(old)}`]);
	tell('the owner after going forward again', await asLeftByNew(later, server));
	assert.equal((await recover(server, { code: later.codesOfThird[0], userId: later.third })).status, 401, 'a code used in the old version is used');
	await stop(server);
	return { later, kept };
}
