// Uses what only the NEW version has: every new kind of stored thing at least
// once. `world.fresh` keeps what was made, for the way back and forward again.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { signInApp } from './ai-app.mjs';
import { existsSync } from 'node:fs';
import { idOf, picture, resumable, room } from './fill.mjs';
import { press } from './fill-more.mjs';

/** The settings the new version adds, each with an answer it does not come with. */
export const NEW_SETTINGS = {
	channel_deletion: { adminsMayDelete: true }, account_names: { refuseLookAlikes: false }, guest_access_opening: { adminsMayOpen: true },
	bot_wake: { ownerBotsWakeEachOther: true, memberAisWakeOwnerBots: true }, member_ai_placement: { membersMayPlace: false },
	ai_conversation_limits: { chainDepth: 4, floorPosts: 5, roomPostsPerMinute: 7, serverPostsPerMinute: 21 }, bot_surface_limits: { forumWaitAfter: 3, writesPerMinutePerRoom: 9 },
	safety_rules_for_admins: { mode: 'block' }, call_helper_machines: { adminsMayAdd: false }, report_handling: { moderatorsHandle: false }, reference_desk_visibility: { beforeSignIn: false },
	erase_deleted_message_files: { eraseFromDisk: true }, upload_links: { plainLinksWork: false, linkHours: 5 }
};

export async function useNewVersion(world, server, { albumItems = true } = {}) {
	// Written on below; the next way back begins with the data of before.
	world = { ...world, votes: structuredClone(world.votes), files: structuredClone(world.files), messages: structuredClone(world.messages), ids: { ...world.ids }, apps: { ...world.apps } };
	const { people: P, rooms: R, ids: I, files } = world;
	const { owner, member_01, member_02, member_03, member_05, member_17, member_18 } = P;
	const fresh = (world.fresh = { settings: {} });
	for (const person of [owner, P.admin_one, P.moderator, member_01, member_02, member_03, P.member_04, member_05]) await person.connect();

	// Albums: an item with its adder, an arranged album, and an item in one that nobody arranged.
	const add = async (who, album, key) => (await who.post(`/api/albums/${album}/items`, { attachmentUrl: files[key].url, attachmentName: `${key}.png`, attachmentSize: files[key].size, attachmentMime: 'image/png', caption: `added since: ${key}` })).item;
	const album = async (who, name) => (await who.post('/api/albums', { scopeType: 'channel', scopeId: R.gallery, name })).album.id;
	if (albumItems) {
		fresh.item = await add(member_03, I.albums[0], 'art_3');
		assert.equal(String(fresh.item.added_by), String(member_03.id), 'a new item says who added it');
		fresh.taken = await add(member_02, I.albums[1], 'art_2');
		await member_02.remove(`/api/albums/${I.albums[1]}/items/${fresh.taken.id}`);
	}
	const listed = (await owner.ok(`/api/albums/${I.albums[0]}/items`)).items.map(entry => entry.id);
	await owner.put(`/api/albums/${I.albums[0]}/items/reorder`, { itemIds: [...listed].reverse() });
	// Every album that was arranged: the order chosen, and which of its pictures were added since the update.
	fresh.albums = { [I.albums[0]]: { order: [...listed].reverse(), added: fresh.item ? [fresh.item.id] : [] } };

	// A second album, arranged twice, with one picture added after it was arranged: that one goes to the end.
	if (albumItems) {
		const arranged = await album(member_02, 'Arranged since');
		const four = []; for (const key of ['one', 'two', 'art_1', 'icon']) four.push((await add(member_02, arranged, key)).id);
		const put = async itemIds => (await member_02.put(`/api/albums/${arranged}/items/reorder`, { itemIds })).items.map(entry => entry.id);
		await put([...four].reverse());
		const [one, two, three, last] = four, wanted = [two, last, one, three];
		assert.deepEqual(await put(wanted), wanted, 'the album is in the order that was chosen last');
		const late = (await add(member_02, arranged, 'art_2')).id;
		fresh.albums[arranged] = { order: [...wanted, late], added: [...wanted, late] };
		assert.deepEqual((await owner.ok(`/api/albums/${arranged}/items`)).items.map(entry => entry.id), fresh.albums[arranged].order, 'a new picture goes behind the arranged ones');
	}

	// Forum votes: pressed twice, switched, and switched back; one press each is all that counts.
	const [start, beans] = I.votePosts;
	const first = await press(world, start, 'member_02', 'up'), again = await press(world, start, 'member_02', 'up');
	assert.deepEqual([again.votes_up, again.my_vote], [first.votes_up, 'up'], 'a repeated vote counts once');
	for (const direction of ['down', 'up', 'down']) await press(world, beans, 'member_12', direction);
	for (const direction of ['up', 'down']) await press(world, I.votePosts[4], 'member_11', direction);
	// The owner's bots share one vote: now the other one has the last word. (A member's own AI has no tool to vote with.)
	// They do not see what was written before the room was opened to AIs, so they vote on a thread from now.
	const since = (await member_02.post(`/api/forum/${R.forum}/threads`, { title: 'Since the update', body: 'x', tags: [], category: 'questions' }));
	fresh.thread = idOf(since, 'thread', 'post'); world.votes = { ...world.votes, [fresh.thread]: { room: 'forum', thread: fresh.thread, presses: [] } };
	for (const [bot, direction] of [['bot_helper', 'up'], ['bot_news', 'down'], ['bot_helper', 'up'], ['bot_news', 'up'], ['bot_helper', 'down']]) await press(world, fresh.thread, bot, direction);

	// Files: a new one behind a signed link, one closed with its message.
	const upload = async (who, name, number) => (await resumable(who, R.lobby, name, 'image/png', picture(number))).fileUrl.replace(/^https?:\/\/[^/]+/, '');
	fresh.file = await upload(member_01, 'since.png', 200);
	await member_01.enter(R.lobby);
	fresh.fileMessage = await member_01.say(R.lobby, { type: 'file', text: 'Shared: since.png', fileUrl: fresh.file, fileName: 'since.png', fileSize: 100 });
	fresh.closedFile = await upload(member_01, 'closed.png', 201);
	const closing = await member_01.say(R.lobby, { type: 'file', text: 'Shared: closed.png', fileUrl: fresh.closedFile, fileName: 'closed.png', fileSize: 100 });
	await member_01.ask('delete-message', { channelId: R.lobby, messageId: closing }, 'message-deleted', value => value.messageId === closing, 'delete-error');
	world.files = { ...files, since: { url: fresh.file, sha256: createHash('sha256').update(picture(200)).digest('hex'), by: member_01.name }, closed_since: { url: fresh.closedFile, sha256: '', closed: true, by: member_01.name } };
	const wait = Date.now();
	while ((await member_01.call(fresh.closedFile)).status === 200) assert.ok(Date.now() - wait < 20_000, 'the file of a deleted message closes');
	await closeAndErase(world, server);

	// Messages of the kinds that older builds stored differently.
	fresh.messages = {
		answer: await member_02.enter(R.lobby).then(() => member_02.say(R.lobby, { text: 'an answer since the update', replyTo: world.messages.question.id })),
		gif: await member_02.say(R.lobby, { type: 'gif', text: '', gifUrl: 'https://media.example.com/since.gif' }),
		plain: await member_02.say(R.lobby, 'a plain word since the update'),
		secret: await member_01.whisper(R.dm_secret, 'a secret since the update')
	};
	await owner.enter(R.lobby);
	await owner.ask('toggle-pin-message', { channelId: R.lobby, messageId: fresh.messages.plain }, 'message-pinned', undefined, 'pin-error');
	fresh.room = await room(owner, 'since the update', 'text');
	await owner.put(`/api/channels/${fresh.room}/retention`, { retention: 'forever' });
	world.rooms = { ...R, since: fresh.room };
	await owner.enter(fresh.room); await owner.say(fresh.room, 'the first word in a new room');

	// Private chats: hidden for one side, erased for both, bots let in, who may offer a file.
	await member_05.ask('delete-dm', { channelId: R.dm_staff }, 'dm-deleted', undefined, 'dm-error');
	await member_01.put(`/api/conversation-bot-workspace/${R.dm_readable}`, { allowed: true });
	await member_02.put('/api/file-offers/me', { allowFrom: 'anybody' });
	await member_01.put('/api/file-offers/me', { allowFrom: 'nobody' });

	// Members' own AIs: one that works, one refused with a reason, one taken back, one paused, one retired.
	const request = async (who, username) => (await who.post('/api/bot/member-ai/request', { username, note: 'for made-up cards' })).requestId;
	const approve = async (who, username) => (await owner.provenPost('/api/bot/member-ai/approve', { requestId: await request(who, username) })).botUserId;
	fresh.ai = await approve(member_01, 'made_up_own_ai');
	await owner.post('/api/bot/member-ai/deny', { requestId: await request(member_02, 'made_up_refused_ai'), reason: 'not this month' });
	await member_02.post('/api/bot/member-ai/withdraw', { requestId: await request(member_02, 'made_up_withdrawn_ai') });
	fresh.pausedAi = await approve(member_17, 'made_up_paused_ai');
	await member_17.post('/api/bot/member-ai/pause', { botUserId: fresh.pausedAi, paused: true });
	fresh.retiredAi = await approve(member_18, 'made_up_retired_ai');
	await owner.post('/api/bot/member-ai/retire', { botUserId: fresh.retiredAi });
	await member_01.post('/api/bot/member-ai/channel-access', { botUserId: fresh.ai, channelId: R.lobby, allow: true });
	await member_01.post('/api/bot/member-ai/wake', { botUserId: fresh.ai, myOtherAis: true, people: true, otherMembersAis: false });
	const connection = await member_01.provenPost('/api/bot/member-ai/connect', { botUserId: fresh.ai, app: 'codex', origin: server.origin });
	world.apps.member_ai = await signInApp(member_01, connection.connection ?? connection, await member_01.proven());

	// Who pays for a bot.
	await owner.post('/api/bot/sponsor', { botUserId: P.bot_news.id, sponsorUserId: member_01.id });
	await owner.provenPost('/api/bot/project-access', { botUserId: P.bot_news.id, channelId: R.project, allow: true });
	await member_01.post('/api/bot/sponsor/share', { botUserId: P.bot_news.id, channelId: R.project, shared: true });

	// Voice rules, a second door for speakers.
	await owner.put(`/api/voice-policy/${R.voice_listen}`, { entryMode: 'listen_only', listenOnlySpeakers: 'moderators' });
	// A community timeout from a report, ended for every room at once.
	const bad = await P.member_04.enter(R.lobby).then(() => P.member_04.say(R.lobby, 'one more made-up insult'));
	const report = await member_01.post('/api/server-center/reports', { channelId: R.lobby, messageId: bad, reason: 'harassment', comment: null });
	await owner.post(`/api/server-center/reports/${report.id ?? report.report?.id}/action`, { kind: 'channel_timeout', reason: 'made up', minutes: 9000 });
	await owner.post(`/api/server-center/members/${P.member_04.id}/timeouts/lift`, {});
	await owner.post('/api/server-center/owner-setup/done');

	for (const [key, value] of Object.entries(NEW_SETTINGS)) {
		await owner.provenPost(`/api/admin/policies/${key}`, value);
		const now = await owner.ok(`/api/admin/policies/${key}`);
		fresh.settings[key] = now.config ?? now;
		for (const [field, wanted] of Object.entries(value)) assert.deepEqual((now.config ?? now)[field], wanted, `${key}.${field} was saved`);
	}
	const name = fresh.file.split('/').pop();
	let signed = await member_01.post('/api/upload/links', { names: [name] });
	if (signed.needsRefresh) {
		// A sign-in from before the update has to be renewed once; the app does this by itself.
		fresh.neededRefresh = true;
		const renewed = await member_01.post('/api/auth/refresh', { refreshToken: member_01.refresh });
		member_01.token = renewed.accessToken; member_01.refresh = renewed.refreshToken;
		signed = await member_01.post('/api/upload/links', { names: [name] });
	}
	fresh.link = signed.links[name].url.replace(/^https?:\/\/[^/]+/, '');
	assert.equal((await fetch(server.origin + fresh.link)).status, 200, 'the signed link opens the file');
	assert.notEqual((await fetch(server.origin + fresh.file)).status, 200, 'the plain address does not, once that is switched off');
	for (const person of Object.values(P)) person.disconnect();
	return world;
}

/**
 * The files of fill-more.mjs, one use after the other taken away: a file closes
 * with its last use and never before, and its bytes go only while the owner's switch is on.
 */
async function closeAndErase(world, server) {
	const { people: P, rooms: R, ids: I, messages: M, files } = world, { owner, member_02, member_01 } = P;
	const path = key => `${server.home}/uploads/${files[key].url.split('/').pop()}`;
	const settled = async (key, closed) => {
		// A close happens a moment after the delete is answered; staying open can only be told after the same moment.
		const until = Date.now() + (closed ? 20_000 : 700);
		let status;
		do { status = (await owner.call(files[key].url)).status; if (closed && status !== 200) break; await new Promise(done => setTimeout(done, 50)); } while (Date.now() < until);
		assert.equal(status, closed ? 410 : 200, `${key} is ${closed ? 'closed' : 'open'}`);
		if (closed) files[key].closed = true;
	};
	const onDisk = async (key, there) => { for (let wait = 0; existsSync(path(key)) !== there && wait < 200; wait++) await new Promise(done => setTimeout(done, 50)); assert.equal(existsSync(path(key)), there, `the bytes of ${key} are ${there ? 'still there' : 'gone'}`); if (!there) files[key].erased = true; };
	const drop = async key => { await member_02.ask('delete-message', { channelId: R[M[key].room], messageId: M[key].id }, 'message-deleted', value => value.messageId === M[key].id, 'delete-error'); M[key].gone = true; };
	await member_02.enter(R.lobby);
	await drop('use_once'); await settled('use_once', true); await onDisk('use_once', true);
	await drop('use_pair_first'); await settled('use_pair', false);
	await drop('use_pair_second'); await settled('use_pair', true);
	await drop('use_half_second'); await settled('use_half', true);
	await drop('use_album'); await settled('use_album', false);
	await drop('use_wiki'); await settled('use_wiki', false);
	await owner.remove(`/api/channels/${R.closing}`); M.in_closing.gone = M.in_closing_two.gone = true;
	await settled('room_only', true); await onDisk('room_only', true); await settled('room_and_lobby', false);

	await owner.provenPost('/api/admin/policies/erase_deleted_message_files', { eraseFromDisk: true });
	await drop('use_erase'); await settled('use_erase', true); await onDisk('use_erase', false);
	await drop('use_erase_pair_first'); await settled('use_erase_pair', false); await onDisk('use_erase_pair', true);
	// A file somebody reported stays on the disk until the report is closed.
	const report = await member_01.post('/api/server-center/reports', { channelId: R.lobby, messageId: M.use_reported.id, reason: 'other', comment: null });
	I.openReport = report.id ?? report.report?.id;
	await drop('use_reported'); await settled('use_reported', true); await onDisk('use_reported', true);
}
