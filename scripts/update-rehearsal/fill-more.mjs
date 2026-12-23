// More made-up content for a server of the OLD version: forum votes of every
// kind, files that are used twice or belong to something deleted, and rooms
// and private chats longer than one page. `world.votes`, `world.uses` and
// `world.far` say what was put in, so expect.mjs can ask for exactly that.
import assert from 'node:assert/strict';
import { idOf } from './fill.mjs';
import { together } from './client.mjs';

/**
 * Every press of a vote button is written down with who pressed. The old
 * version counts presses, the new one voters (expect.mjs works out both).
 */
export async function press(world, post, who, direction) {
	const { room, thread } = world.votes[post];
	const answer = await world.people[who].post(`/api/forum/${world.rooms[room]}/threads/${thread}/posts/${post}/vote`, { direction });
	// The new version answers with your vote, and stores nothing when you press the same again.
	const before = world.votes[post].presses.filter(([voter]) => voter === who).at(-1)?.[1];
	if (!('my_vote' in answer && before === direction)) world.votes[post].presses.push([who, direction]);
	return answer;
}

export async function fillVotes(world) {
	const { people: P, rooms: R, ids: I } = world;
	const thread = async (who, room, title) => { const id = idOf(await who.post(`/api/forum/${R[room]}/threads`, { title, body: 'A made-up vote.', tags: [], category: 'questions' }), 'thread', 'post'); world.votes[id] = { room, thread: id, presses: [] }; return id; };
	const reply = async (who, room, inside, body) => { const id = idOf(await who.post(`/api/forum/${R[room]}/threads/${inside}/posts`, { body, tags: [] }), 'post'); world.votes[id] = { room, thread: inside, presses: [] }; return id; };
	// Removed with its votes: no screen shows it, but its votes are still rows of the database.
	world.votesGone = {};
	const gone = id => { world.votesGone[id] = world.votes[id]; delete world.votes[id]; };

	I.voteThread = await thread(P.member_02, 'forum', 'Which seeds?');
	I.votePosts = [I.voteThread]; for (const body of ['Beans.', 'Peas.', 'Corn.', 'Nothing.']) I.votePosts.push(await reply(P.member_03, 'forum', I.voteThread, body));
	const [start, beans, peas, corn, nothing] = I.votePosts;
	// Many people, one press each; two of them the other way.
	for (const name of ['member_11', 'member_12', 'member_13', 'member_14', 'member_16', 'member_17']) await press(world, start, name, name === 'member_14' || name === 'member_17' ? 'down' : 'up');
	// Changed: up, then down, then up again; and one person who pressed the same five times.
	for (const direction of ['up', 'down', 'up']) await press(world, beans, 'member_11', direction);
	for (let time = 0; time < 5; time++) await press(world, beans, 'member_12', 'down');
	// Bots of the owner: the last one that gave or changed its vote speaks for all of them.
	await press(world, peas, 'bot_helper', 'up'); await press(world, peas, 'bot_news', 'up'); await press(world, peas, 'bot_off', 'down'); await press(world, peas, 'member_11', 'up');
	// Bots only, pressed again and again; the last press repeats what that bot had said before.
	await press(world, corn, 'bot_helper', 'down'); await press(world, corn, 'bot_news', 'up'); await press(world, corn, 'bot_news', 'up'); await press(world, corn, 'bot_helper', 'down');
	assert.ok(nothing, 'one post stays without a vote');
	// People who are banned or staff later on voted too.
	await press(world, start, 'member_08', 'up'); await press(world, start, 'admin_one', 'up'); await press(world, start, 'owner', 'down');

	// A forum that is closed to AIs afterwards: their votes stay stored and count no more.
	I.humanThread = await thread(P.member_01, 'forum_human', 'For people only');
	await press(world, I.humanThread, 'bot_helper', 'up'); await press(world, I.humanThread, 'member_12', 'up'); await press(world, I.humanThread, 'member_13', 'down');

	// Votes on a removed post, and in a forum that is deleted whole.
	const removed = await reply(P.member_04, 'forum', I.voteThread, 'to be removed with its votes');
	await press(world, removed, 'member_11', 'up'); await press(world, removed, 'member_11', 'up');
	await P.member_04.remove(`/api/forum/${R.forum}/threads/${I.voteThread}/posts/${removed}`); gone(removed);
	const lost = await thread(P.member_01, 'forum_gone', 'Goes with its forum');
	await press(world, lost, 'member_11', 'up'); await press(world, lost, 'member_11', 'up'); gone(lost);
	await P.owner.remove(`/api/channels/${R.forum_gone}`);
}

/**
 * Files and where each is used. `upload(key, who, room, number)` puts a picture in, `item` one into an album.
 * What the new version does with them is in use-new.mjs; here they only have to be there.
 */
export async function fillUses(world, { upload, item, speak }) {
	const { people: P, rooms: R, ids: I, files } = world;
	const show = (key, who, where, file) => speak(key, who, where, { type: 'file', text: `Shared: ${file}.png`, fileUrl: files[file].url, fileName: `${file}.png`, fileSize: files[file].size });
	for (const [at, key] of ['use_once', 'use_pair', 'use_half', 'use_album', 'use_wiki', 'use_erase', 'use_erase_pair', 'use_reported'].entries()) await upload(key, P.member_02, R.lobby, 300 + at);
	for (const key of ['use_once', 'use_album', 'use_wiki', 'use_erase', 'use_reported']) await show(key, P.member_02, 'lobby', key);
	for (const file of ['use_pair', 'use_half', 'use_erase_pair']) for (const time of ['first', 'second']) await show(`${file}_${time}`, P.member_02, 'lobby', file);
	// One of its two messages is deleted before the update already.
	await P.member_02.ask('delete-message', { channelId: R.lobby, messageId: world.messages.use_half_first.id }, 'message-deleted', value => value.messageId === world.messages.use_half_first.id, 'delete-error');
	I.usedItem = await item(P.member_02, I.albums[0], 'use_album');
	const page = await P.member_02.post(`/api/wiki/${R.wiki}/pages`, { title: 'With a picture', body: `Look: ![it](${files.use_wiki.url})` });
	I.pageWithFile = idOf(page.page ?? page, 'page');
	// A room that is deleted after the update: one file only there, one also in the lobby.
	await together([P.member_02, P.member_03], 1, person => person.post(`/api/channels/${R.closing}/join`));
	await P.member_02.enter(R.closing);
	await upload('room_only', P.member_02, R.closing, 320); await upload('room_and_lobby', P.member_02, R.closing, 321);
	await show('in_closing', P.member_02, 'closing', 'room_only'); await show('in_closing_two', P.member_02, 'closing', 'room_and_lobby');
	await show('from_closing', P.member_02, 'lobby', 'room_and_lobby');
}

/** Longer than a page of a hundred, with something special far back in each. */
export async function fillLongChats(world) {
	const { people: P, rooms: R } = world;
	const far = (world.far = {});
	const talk = async (room, names, count, say) => {
		for (const name of names) await P[name].enter(R[room]);
		const ids = [];
		// One after the other: the order is part of what is compared.
		for (let at = 0; at < count; at++) ids.push(await say(P[names[at % names.length]], `line ${at} of ${room}`));
		return ids;
	};
	const plain = room => (who, text) => who.say(R[room], text);
	far.dm_readable = await talk('dm_readable', ['member_01', 'member_03'], 230, plain('dm_readable'));
	far.group_readable = await talk('group_readable', ['member_01', 'member_03', 'member_05'], 130, plain('group_readable'));
	far.dm_secret = await talk('dm_secret', ['member_01', 'member_02'], 120, (who, text) => who.whisper(R.dm_secret, text));
	// The beginning of the long community room, which the old version stores and never shows.
	far.long = await talk('long', ['member_01', 'member_02'], 12, plain('long'));
	const change = async (room, ids) => {
		await P.member_01.ask('edit-message', { channelId: R[room], messageId: ids[2], newText: `line 2 of ${room}, changed` }, 'message-edited', value => value.messageId === ids[2], 'edit-error');
		await P.member_01.ask('delete-message', { channelId: R[room], messageId: ids[4] }, 'message-deleted', value => value.messageId === ids[4], 'delete-error');
		await P.member_01.ask('add-emoji-reaction', { channelId: R[room], messageId: ids[6], emojiId: '1F44D' }, 'emoji-reaction-added', value => value.messageId === ids[6], 'reaction-error');
		// In the old version members pin nothing, not even in their own chats.
		if (room === 'long') await P.owner.ask('toggle-pin-message', { channelId: R[room], messageId: ids[8] }, 'message-pinned', value => value.messageId === ids[8], 'pin-error');
	};
	await P.owner.enter(R.long);
	await change('dm_readable', far.dm_readable); await change('long', far.long);
}

/** More devices for notifications: two of one person, one that was taken away again, choices of a second person. */
export async function fillDevices(world) {
	const { people: P, rooms: R } = world;
	const device = async (who, name) => {
		const pair = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
		await who.post('/api/push/subscribe', { endpoint: `https://push.invalid/${name}`, deviceId: name, platform: 'web', keys: { p256dh: Buffer.from(await crypto.subtle.exportKey('raw', pair.publicKey)).toString('base64url'), auth: Buffer.alloc(16, 9).toString('base64url') } });
		return `https://push.invalid/${name}`;
	};
	world.ids.devices = [await device(P.member_17, 'made-up-phone'), await device(P.member_17, 'made-up-laptop')];
	world.ids.deviceGone = await device(P.member_17, 'made-up-old-phone');
	await P.member_17.remove('/api/push/subscribe', { endpoint: world.ids.deviceGone });
	await P.member_17.put('/api/push/preferences', { directMessages: true, calls: false });
	await P.member_17.put('/api/push/channels', { enabled: [R.lobby] });
}
