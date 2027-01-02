// Fills a server of the OLD version through its real doors, with made-up
// people and made-up content. Every thing that is made is written down in
// `world`, so that a thing the server silently refuses cannot be forgotten.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { deflateSync, crc32 } from 'node:zlib';
import { signInApp } from './ai-app.mjs';
import { fillDevices, fillLongChats, fillUses, fillVotes, press } from './fill-more.mjs';
import { PASSWORD, Person, once, together } from './client.mjs';
import { pause } from './server.mjs';

const Y = createRequire(new URL('../../frontend/package.json', import.meta.url))('yjs');

/** A real little PNG, different for every number. */
export function picture(number, size = 24) {
	const chunk = (name, data) => {
		const body = Buffer.concat([Buffer.from(name), data]);
		const out = Buffer.alloc(body.length + 8);
		out.writeUInt32BE(data.length, 0); body.copy(out, 4); out.writeUInt32BE(crc32(body), body.length + 4);
		return out;
	};
	const head = Buffer.alloc(13);
	head.writeUInt32BE(size, 0); head.writeUInt32BE(size, 4); head[8] = 8; head[9] = 2;
	const rows = Buffer.alloc((size * 3 + 1) * size);
	for (let at = 0; at < rows.length; at++) if (at % (size * 3 + 1)) rows[at] = (at * 7 + number * 31 + (at >> 5) * number) & 255;
	return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}
const document_ = (title, body) => {
	const doc = new Y.Doc();
	doc.getText('title').insert(0, title); doc.getText('body').insert(0, body);
	return Buffer.from(Y.encodeStateAsUpdate(doc)).toString('base64');
};

/** The id of a thing the server just made, whatever that answer calls it. */
export function idOf(answer, ...words) {
	for (const inside of [answer, ...words.map(word => answer?.[word]), ...words.map(word => answer?.[`${word}s`]?.[0])]) for (const key of ['id', ...words.flatMap(word => [`${word}Id`, `${word}_id`])]) if (inside?.[key] !== undefined && inside?.[key] !== null) return inside[key];
	throw new Error(`no id of a ${words[0]} in ${JSON.stringify(answer)?.slice(0, 500)}`);
}
export const people = world => Object.values(world.people);
export const by = (world, name) => world.people[name];

/**
 * Puts the same people on another server; their old sign-ins must go on working.
 * Its guests connect at once and stay: both versions remove a guest who was gone
 * for five minutes, about a minute after a start, and that is not what is asked here.
 */
export function moveTo(world, server) {
	const secret = readFileSync(`${server.dataDir}/jwt_secret`, 'utf8').trim();
	const moved = { ...world, secret, people: Object.fromEntries(Object.entries(world.people).map(([name, person]) => [name, person.on(server).lasting(secret)])) };
	if (server.child && !server.guests) {
		const guests = Object.entries(world.people).filter(([name]) => name.startsWith('guest')).map(([, person]) => person.on(server).lasting(secret));
		server.guests = Promise.all(guests.map(async guest => {
			for (let attempt = 1; attempt <= 3; attempt++) {
				try { await guest.connect(); guest.socket.on('disconnect', why => { if (!server.stopping) console.log(`    ${guest.name} was cut off while others looked: ${why}`); }); return; } catch (error) { console.log(`    ${guest.name} could not stay connected (attempt ${attempt}): ${error.message}`); guest.disconnect(); }
			}
		}));
		server.leaving = () => { for (const guest of guests) guest.disconnect(); };
	}
	return moved;
}

export async function room(who, name, type = 'text', more = {}) {
	const answer = await who.post('/api/channels', { name, channel_type: type, ...more });
	const id = idOf(answer, 'channel');
	assert.ok(id, `no room id in ${JSON.stringify(answer)}`);
	return id;
}

export async function resumable(who, channelId, name, mime, bytes, more = {}) {
	const init = await who.post('/api/upload/resumable/init', { fileName: name, fileSize: bytes.length, mimeType: mime, channelId, ...more });
	const half = Math.ceil(bytes.length / 2);
	for (const [from, to] of [[0, half], [half, bytes.length]]) {
		if (from === to) continue;
		await who.ok(`/api/upload/resumable/chunk?uploadId=${init.uploadId}&offset=${from}`, { method: 'PUT', bytes: bytes.subarray(from, to), headers: { 'x-upload-token': init.uploadToken, 'Content-Type': 'application/octet-stream' } });
	}
	return who.post('/api/upload/resumable/complete', { uploadId: init.uploadId, uploadToken: init.uploadToken });
}

export async function report(why, job) {
	try { return await job(); } catch (error) { throw new Error(`${why}: ${error.message}`, { cause: error }); }
}

/**
 * @param server a running server of the old version, with nothing in it
 * @param messages about how many chat messages the whole server gets
 * @param settings change every setting once; otherwise leave all as they come
 */
export async function fill(server, { messages = 2000, settings = true, say = () => {} } = {}) {
	const world = { people: {}, rooms: {}, ids: {}, files: {}, votes: {}, settings };
	const add = (key, person) => (world.people[key] = person);
	const R = world.rooms, I = world.ids;

	say('people');
	const owner = add('owner', await new Person('made_up_owner', server).register());
	const names = ['admin_one', 'admin_two', 'moderator', ...Array.from({ length: 30 }, (_, at) => `member_${String(at + 1).padStart(2, '0')}`)];
	for (const name of names) add(name, await new Person(`made_up_${name}`, server).register());
	const P = world.people;
	await owner.connect();
	const role = (person, roleName) => owner.proven().then(proof => owner.ask('assign-role', { targetUserId: person.id, roleName, stepupToken: proof['X-Stepup-Token'] }, 'assign-role-success', value => value.targetUserId === person.id, 'assign-role-error'));
	await role(P.admin_one, 'admin'); await role(P.admin_two, 'admin'); await role(P.moderator, 'moderator');
	await role(P.member_20, 'developer'); await role(P.member_21, 'artist');
	const invite = await owner.post('/api/invites', { expiresInHours: 24 });
	I.invite = idOf(invite, 'invite'); I.inviteToken = invite.token ?? invite.inviteToken;
	const spare = await owner.post('/api/invites', { expiresInHours: 48 });
	await owner.remove(`/api/invites/${idOf(spare, 'invite')}`);
	// Guests come in only when the owner lets them, whatever else is tried here.
	await owner.post('/api/admin/policies/auth_policy', { mode: 'open', allowGuest: true, allowRegister: true, emailVerifyRequired: false });
	add('guest', await new Person('made_up_guest', server).guest());
	add('guest_two', await new Person('made_up_guest_two', server).guest());

	say('rooms');
	const types = { lobby: 'text', chatter: 'text', long: 'text', live: 'text', week: 'text', minute: 'text', members_only: 'text', mods_only: 'text', admins_only: 'text', role_room: 'text', human: 'text', ai: 'text', news: 'announcement',
		voice: 'voice', voice_muted: 'voice', voice_listen: 'voice', forum: 'forum', forum_human: 'forum', forum_gone: 'forum', closing: 'text', wiki: 'wiki', gallery: 'gallery', incidents: 'incident', board: 'whiteboard', plans: 'planning', project: 'planning' };
	R.folder = await room(owner, 'folder', 'category');
	for (const [name, type] of Object.entries(types)) R[name] = await room(owner, name.replace('_', '-'), type, { description: `the ${name} room` });
	R.inside = await room(owner, 'inside', 'text', { parent_id: R.folder });
	R.deleted = await room(owner, 'deleted-soon');
	const everybody = people(world);
	for (const name of ['lobby', 'chatter', 'long', 'live', 'week', 'minute', 'forum', 'forum_human', 'forum_gone', 'wiki', 'gallery', 'project', 'board', 'incidents', 'news', 'ai', 'human']) {
		await together(everybody.filter(person => person !== owner), 6, person => person.post(`/api/channels/${R[name]}/join`));
	}
	const keep = { lobby: 'forever', chatter: 'forever', long: 'forever', live: 'live', week: '7d', minute: '1m', members_only: 'forever', mods_only: 'forever', admins_only: 'forever', role_room: 'forever', human: 'forever', ai: 'forever', news: 'forever', closing: 'forever', inside: '30d' };
	for (const [name, retention] of Object.entries(keep)) await owner.put(`/api/channels/${R[name]}/retention`, { retention });
	for (const [name, minRole] of [['members_only', 'member'], ['mods_only', 'moderator'], ['admins_only', 'admin']]) await owner.put(`/api/server-center/channel-gates/${R[name]}`, { minRole });
	const roles = await owner.ok('/api/server-center/community-roles');
	const asked = await owner.put('/api/server-center/community-roles', { expectedRevision: roles.revision ?? 0, roles: [{ id: 'community-gardeners', name: 'Gardeners', description: 'made up', selfAssignable: true }, { id: 'community-cooks', name: 'Cooks', selfAssignable: false }], channelRoles: { [R.role_room]: 'community-gardeners' } });
	I.communityRoles = asked.roles?.map(entry => entry.id) ?? ['community-gardeners', 'community-cooks'];
	for (const name of ['member_01', 'member_02']) await owner.put(`/api/server-center/members/${P[name].id}/roles`, { roleIds: ['community-gardeners'] });
	await P.member_03.put('/api/server-center/reception/roles', { roleIds: ['community-gardeners'], expectedRoleIds: [] });

	say('uploads');
	const file = async (key, who, name, mime, bytes, path) => {
		const answer = await who.upload(name, mime, bytes, path ?? '/api/upload');
		const url = answer.fileUrl ?? answer.url ?? answer.imageUrl ?? answer.profilePictureUrl ?? answer.backgroundImageUrl ?? answer.file?.url;
		assert.ok(url, `${key}: no address in ${JSON.stringify(answer)}`);
		world.files[key] = { url: url.replace(/^https?:\/\/[^/]+/, ''), sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.length, by: who.name };
		return world.files[key].url;
	};
	const big = async (key, who, channelId, name, mime, bytes, more) => {
		const answer = await resumable(who, channelId, name, mime, bytes, more);
		const url = answer.fileUrl ?? answer.url;
		assert.ok(url, `${key}: no address in ${JSON.stringify(answer)}`);
		world.files[key] = { url: url.replace(/^https?:\/\/[^/]+/, ''), sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.length, by: who.name };
		return world.files[key].url;
	};
	const text = Buffer.from('notes of a made-up meeting\n'.repeat(40));
	await file('icon', owner, 'icon.png', 'image/png', picture(1));
	for (const [at, name] of ['member_01', 'member_02', 'member_03', 'admin_one'].entries()) {
		const person = P[name];
		const form = new FormData(); form.append('profilePicture', new Blob([picture(10 + at)], { type: 'image/png' }), 'face.png');
		const answer = await person.ok('/api/upload-profile-picture', { method: 'POST', form });
		I[`face_${name}`] = answer.profilePictureUrl ?? answer.url;
	}
	{
		const form = new FormData(); form.append('backgroundImage', new Blob([picture(20)], { type: 'image/png' }), 'background.png');
		await P.member_01.ok('/api/upload-background-image', { method: 'POST', form });
	}
	for (const [who, name] of [[owner, 'sunflower'], [P.admin_one, 'teapot'], [P.admin_one, 'gone_soon']]) {
		const form = new FormData(); form.append('name', name); form.append('file', new Blob([picture(name.length)], { type: 'image/png' }), `${name}.png`);
		await who.ok('/api/emoji/upload', { method: 'POST', form });
	}
	await owner.ask('delete-emoji', { name: 'gone_soon' }, 'delete-emoji-success', undefined, 'delete-emoji-error');
	const blob = await P.member_01.ok(`/api/blobs/upload?originalName=blob.txt&mimeType=text/plain&channelId=${R.lobby}`, { method: 'POST', bytes: text, headers: { 'Content-Type': 'application/octet-stream' } });
	I.blob = blob.hash ?? blob.blob?.hash;
	await big('one', P.member_01, R.lobby, 'one.png', 'image/png', picture(2));
	await big('two', P.member_01, R.lobby, 'two.png', 'image/png', picture(3));
	await big('notes', P.member_01, R.lobby, 'notes.txt', 'text/plain', text);
	await big('sound', P.member_02, R.lobby, 'voice-note.webm', 'audio/webm', Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(5000, 7)]));
	await big('pdf', P.member_02, R.lobby, 'plan.pdf', 'application/pdf', Buffer.from('%PDF-1.4\n%made up\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n'));
	await big('withdrawn', P.member_02, R.lobby, 'withdrawn.png', 'image/png', picture(4));
	await big('of_deleted_message', P.member_02, R.lobby, 'of-deleted.png', 'image/png', picture(5));
	await owner.post('/api/admin/uploads/revoke', { filename: world.files.withdrawn.url.split('/').pop() });
	world.files.withdrawn.closed = true;

	say('profiles and personal settings');
	const online = ['admin_one', 'admin_two', 'moderator', 'member_01', 'member_02', 'member_03', 'member_04', 'member_05', 'member_06', 'member_07', 'member_08', 'member_09', 'guest'];
	for (const name of online) await P[name].connect();
	const profile = (person, change) => { const requestId = randomUUID(); return person.ask('update-profile', { requestId, ...change }, 'profile-updated', undefined, 'profile-update-failed'); };
	await profile(P.member_01, { bio: 'I grow made-up tomatoes.', statusMessage: 'in the garden', color: '#336699', profilePicture: I.face_member_01, bannerUrl: world.files.one.url });
	await profile(P.member_02, { profilePicture: I.face_member_02, username: 'made_up_renamed' }); P.member_02.name = 'made_up_renamed';
	await profile(P.member_03, { profilePicture: I.face_member_03 }); await profile(P.admin_one, { profilePicture: I.face_admin_one, statusMessage: 'on duty' });
	await P.member_01.put('/api/user/layout', { layoutJson: JSON.stringify({ layout: { panels: ['chat', 'people'], width: 311 }, railDensity: 'compact' }) });
	await P.member_01.post('/api/user/theme', { theme_id: 'forest', uniform_font_size: 17 });
	await P.member_02.put('/api/user/settings', { statusMessage: 'made-up status' });
	const push = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
	await P.member_01.post('/api/push/subscribe', { endpoint: 'https://push.invalid/made-up-device', deviceId: 'made-up-device', platform: 'web', keys: { p256dh: Buffer.from(await crypto.subtle.exportKey('raw', push.publicKey)).toString('base64url'), auth: Buffer.alloc(16, 5).toString('base64url') } });
	await P.member_01.put('/api/push/preferences', { directMessages: false, calls: true });
	await P.member_01.put('/api/push/channels', { enabled: [R.lobby, R.news] });
	const games = await P.member_01.ok('/api/games/me');
	await P.member_01.put('/api/games/me', { revision: games.revision, entries: [{ key: 'steam:400', title: 'Made-up Game', platform: 'pc', tags: ['calm'], note: 'evenings', rotation: true, favorite: true, invitations: true, visibility: 'server' }], showSteamLink: false });
	const badge = (person, badgeId) => owner.ask('assign-badge', { targetUserId: person.id, badgeId }, 'assign-badge-success', undefined, 'assign-badge-error');
	await badge(P.member_01, 'founder'); await badge(P.member_01, 'supporter'); await badge(P.member_02, 'bug-hunter');
	await owner.ask('remove-badge', { targetUserId: P.member_01.id, badgeId: 'supporter' }, 'remove-badge-success', undefined, 'remove-badge-error');

	say('friends, private chats and groups');
	const befriend = async (from, to, accept = true) => {
		await from.post('/api/friends/requests', { user_id: to.id });
		if (!accept) return;
		const { incoming, requests } = await to.ok('/api/friends');
		const request = (incoming ?? requests).find(entry => JSON.stringify(entry).includes(String(from.id)));
		await to.post(`/api/friends/requests/${idOf(request, 'request')}/accept`);
	};
	await befriend(P.member_01, P.member_02); await befriend(P.member_01, P.member_03); await befriend(P.member_04, P.member_01, false);
	const dm = async (from, to) => (await from.ask('create-dm', { targetUserId: String(to.id) }, 'dm-created', undefined, 'dm-error')).channelId ?? `dm-${[`user-${from.id}`, `user-${to.id}`].sort().join('-')}`;
	for (const name of ['member_01', 'member_02', 'member_03', 'member_04']) await P[name].makeDevice();
	R.dm_secret = await dm(P.member_01, P.member_02);
	await P.member_01.encryptRoom(R.dm_secret);
	R.dm_readable = await dm(P.member_01, P.member_03);
	for (const name of ['member_01', 'member_03']) await P[name].post(`/api/e2ee/channels/${R.dm_readable}/allow-server-readable`);
	R.dm_staff = await dm(P.member_05, P.admin_one);
	for (const name of ['member_05', 'admin_one']) await P[name].post(`/api/e2ee/channels/${R.dm_staff}/allow-server-readable`);
	R.dm_gone = await dm(P.member_06, P.member_07);
	const group = async (from, name, members) => (await from.group('create-group', { groupName: name, userIds: members.map(person => `user-${person.id}`) }));
	const secret = await group(P.member_01, 'secret garden', [P.member_02, P.member_04]);
	R.group_secret = secret.channelId; await P.member_01.encryptRoom(R.group_secret);
	const open_ = await group(P.member_03, 'open table', [P.member_01, P.member_05, P.member_06]);
	R.group_readable = open_.channelId;
	for (const name of ['member_03', 'member_01', 'member_05', 'member_06']) await P[name].post(`/api/e2ee/channels/${R.group_readable}/allow-server-readable`);
	for (const conversation of [R.dm_secret, R.dm_readable, R.dm_staff, R.group_secret, R.group_readable]) {
		const members = Object.values(P).filter(person => person.socket);
		for (const person of members) if ((await person.call(`/api/channels/${conversation}/retention`)).status === 200) { await person.call(`/api/channels/${conversation}/retention`, { method: 'PUT', body: { retention: 'forever' } }); }
	}
	await P.member_03.group('kick-group-member', { channelId: R.group_readable, targetUserId: `user-${P.member_06.id}`, expectedRevision: open_.membershipRevision });
	await P.member_01.whisper(R.dm_secret, 'the secret of the tomatoes');
	await P.member_02.whisper(R.dm_secret, 'is only water', { gifUrl: 'https://media.example.com/wink.gif' });
	await P.member_04.whisper(R.group_secret, 'meet behind the shed');
	await P.member_01.say(R.dm_readable, 'a readable word');
	await P.member_03.say(R.dm_readable, 'and a readable answer');
	await P.member_05.say(R.dm_staff, 'may I ask something?');
	await P.member_03.say(R.group_readable, 'who comes to dinner?');
	await P.member_06.ask('delete-dm', { channelId: R.dm_gone }, 'dm-deleted', undefined, 'dm-error');
	const note = await P.member_01.post(`/api/conversation-notes/${R.dm_readable}`, { content: JSON.stringify({ title: 'Shopping', text: 'made-up apples' }) });
	I.note = idOf(note, 'note');

	say('messages of every kind');
	const M = (world.messages = {});
	const speak = async (key, who, where, message) => (M[key] = { id: await who.say(R[where], message), room: where });
	for (const person of Object.values(P)) if (person.socket && person !== P.guest) await person.enter(R.lobby);
	await P.guest.enter(R.lobby);
	await speak('one_file', P.member_01, 'lobby', { type: 'file', text: 'Shared: one.png', fileUrl: world.files.one.url, fileName: 'one.png', fileSize: world.files.one.size });
	await speak('several_files', P.member_01, 'lobby', { type: 'file', text: 'a picture and notes', isSpoiler: true, files: [{ fileUrl: world.files.two.url, fileName: 'two.png', fileSize: world.files.two.size, mimeType: 'image/png' }, { fileUrl: world.files.notes.url, fileName: 'notes.txt', fileSize: text.length, mimeType: 'text/plain' }] });
	await speak('sound', P.member_02, 'lobby', { type: 'file', text: '', fileUrl: world.files.sound.url, fileName: 'voice-note.webm', fileSize: world.files.sound.size });
	await speak('gif', P.member_02, 'lobby', { type: 'gif', text: '', gifUrl: 'https://media.example.com/wave.gif' });
	await speak('emoji', P.member_02, 'lobby', { type: 'emoji', text: ':sunflower:', emojiUrl: '/uploads/sunflower.png', emojiName: 'sunflower' });
	await speak('question', P.member_03, 'lobby', 'Who brings the cake?');
	await speak('answer', P.member_01, 'lobby', { text: 'I do.', replyTo: M.question.id });
	await speak('place', P.member_01, 'lobby', { text: 'Meet at the pond', entities: [{ kind: 'place', start: 8, end: 16, targetId: 'pond', label: 'the pond' }] });
	await speak('mention', P.member_01, 'lobby', `@${P.member_02.name} look`);
	await speak('unicode', P.member_04, 'lobby', 'สวัสดี · ñandú · 🌻👩‍🌾 · <b>not bold</b> · "quotes" \\ back\\slash');
	await speak('long_text', P.member_04, 'lobby', 'A long message. '.repeat(240));
	await speak('from_guest', P.guest, 'lobby', 'hello from a guest');
	await speak('unpinned', P.member_03, 'lobby', 'pinned for a moment');
	await speak('deleted', P.member_03, 'lobby', 'to be deleted');
	await speak('deleted_with_file', P.member_02, 'lobby', { type: 'file', text: 'Shared: of-deleted.png', fileUrl: world.files.of_deleted_message.url, fileName: 'of-deleted.png', fileSize: world.files.of_deleted_message.size });
	await speak('removed_by_staff', P.member_05, 'lobby', 'a made-up insult');
	await speak('reported', P.member_05, 'lobby', 'another made-up insult');
	for (const [where, who] of [['news', P.admin_one], ['members_only', owner], ['mods_only', P.moderator], ['admins_only', P.admin_one], ['role_room', P.member_01], ['human', P.member_01], ['ai', P.member_01], ['week', P.member_01], ['minute', P.member_01], ['live', P.member_01]]) {
		await who.post(`/api/channels/${R[where]}/join`);
		await who.enter(R[where]);
		await speak(`in_${where}`, who, where, `written in ${where}`);
	}
	await owner.enter(R.inside); await speak('in_inside', owner, 'inside', 'written inside a folder');
	const toggle = (who, key) => who.ask('toggle-pin-message', { channelId: R[M[key].room], messageId: M[key].id }, 'message-pinned', value => value.messageId === M[key].id, 'pin-error');
	await toggle(owner, 'question'); await toggle(owner, 'several_files'); await toggle(owner, 'unpinned'); await toggle(owner, 'unpinned');
	await P.member_03.ask('edit-message', { channelId: R.lobby, messageId: M.question.id, newText: 'Who brings the big cake?' }, 'message-edited', value => value.messageId === M.question.id, 'edit-error');
	for (const [who, key] of [[P.member_03, 'deleted'], [P.member_02, 'deleted_with_file'], [P.moderator, 'removed_by_staff']]) await who.ask('delete-message', { channelId: R.lobby, messageId: M[key].id }, 'message-deleted', value => value.messageId === M[key].id, 'delete-error');
	world.files.of_deleted_message.closed = true;
	const react = async (who, key, emoji) => {
		await who.ask('add-emoji-reaction', { channelId: R[M[key].room], messageId: M[key].id, ...emoji }, 'emoji-reaction-added', value => value.userId === who.id && value.messageId === M[key].id, 'reaction-error');
	};
	for (const [who, emoji] of [[P.member_01, { emojiId: '1F44D' }], [P.member_02, { emojiId: '1F44D' }], [P.member_03, { emojiId: 'emo_sunflower' }]]) await react(who, 'question', emoji);
	await owner.put(`/api/server-center/reaction-roles/${M.question.id}`, { channelId: R.lobby, rules: [{ emojiId: '🌻', roleId: 'community-gardeners' }] });
	const deleting = await room(owner, 'deleted-with-content'); R.deleted_with_content = deleting;
	await owner.enter(deleting); await owner.say(deleting, 'goes with the room');
	await big('of_deleted_room', owner, deleting, 'of-deleted-room.png', 'image/png', picture(6));
	await owner.say(deleting, { type: 'file', text: 'Shared: of-deleted-room.png', fileUrl: world.files.of_deleted_room.url, fileName: 'of-deleted-room.png', fileSize: world.files.of_deleted_room.size });
	await owner.remove(`/api/channels/${deleting}`); await owner.remove(`/api/channels/${R.deleted}`);
	world.files.of_deleted_room.closed = true;

	say('forum, wiki, projects, gallery, albums, boards, documents');
	const thread = await P.member_01.post(`/api/forum/${R.forum}/threads`, { title: 'How deep do I plant?', body: 'Made-up question.', tags: ['garden', 'help'], category: 'questions' });
	I.thread = idOf(thread, 'thread', 'post');
	const post = async (who, body) => { const answer = await who.post(`/api/forum/${R.forum}/threads/${I.thread}/posts`, { body, tags: [] }); return idOf(answer, 'post'); };
	const [first, second, third] = [await post(P.member_02, 'Two fingers deep.'), await post(P.member_03, 'Three.'), await post(P.member_04, 'to be removed')];
	I.posts = [first, second, third];
	for (const id of [I.thread, first, second]) world.votes[id] = { room: 'forum', thread: I.thread, presses: [] };
	for (const name of ['member_01', 'member_03', 'member_05']) await press(world, first, name, 'up');
	await press(world, second, 'member_06', 'down');
	// One person pressed four times, and one changed their mind.
	for (let time = 0; time < 4; time++) await press(world, I.thread, 'member_07', 'up');
	for (const direction of ['up', 'down']) await press(world, I.thread, 'member_03', direction);
	await P.member_01.post(`/api/forum/${R.forum}/threads/${I.thread}/posts/${first}/solution`);
	await P.member_03.put(`/api/forum/${R.forum}/threads/${I.thread}/posts/${second}`, { body: 'Three, no: four.' });
	await P.member_04.remove(`/api/forum/${R.forum}/threads/${I.thread}/posts/${third}`);
	const page = async (title, body, more = {}) => { const answer = await P.member_01.post(`/api/wiki/${R.wiki}/pages`, { title, body, ...more }); return answer.page ?? answer; };
	const wiki = await page('Garden rules', 'Water in the evening.');
	I.page = idOf(wiki, 'page');
	const stamp = value => value.updatedAtMicros ?? value.updated_at_micros;
	const second_ = await P.member_02.put(`/api/wiki/${R.wiki}/pages/${I.page}`, { expectedUpdatedAtMicros: stamp(wiki), title: 'Garden rules', body: 'Water in the evening.\n\nNever at noon.' });
	const history = await P.member_01.ok(`/api/wiki/${R.wiki}/pages/${I.page}/revisions`);
	I.revisions = (history.revisions ?? history).map(entry => idOf(entry, 'revision'));
	assert.ok(I.revisions.length, 'a changed page keeps its earlier text');
	const child = await page('Tools', 'A spade.', { parentPageId: I.page }); I.childPage = idOf(child, 'page');
	const gone = await page('Wrong page', 'x');
	await P.member_01.remove(`/api/wiki/${R.wiki}/pages/${idOf(gone, 'page')}?expectedUpdatedAtMicros=${stamp(gone)}`);
	assert.ok(I.page && stamp(second_.page ?? second_), 'the wiki answered in an unknown form');
	const card = async (who, title, more = {}) => { const answer = await who.post(`/api/projects/${R.project}/tasks`, { operationId: randomUUID(), title, description: 'made up', status: 'todo', priority: 'medium', ...more }); return answer.task ?? answer; };
	const dig = await card(P.member_01, 'Dig the bed', { checklist: [{ id: 'c1', title: 'find spade', done: true }, { id: 'c2', title: 'dig', done: false }], dueDateMillis: 1893456000000, assigneeUserId: P.member_02.id, humanEstimateMinutes: 90 });
	const sow = await card(P.member_02, 'Sow', { relatedTaskIds: [idOf(dig, 'task')] });
	I.cards = [dig, sow].map(value => idOf(value, 'task'));
	await P.member_02.put(`/api/projects/${R.project}/tasks/${I.cards[0]}`, { expectedRevision: dig.revision, title: 'Dig the big bed', description: 'made up, longer', status: 'in_progress', priority: 'high', assigneeUserId: P.member_02.id });
	const work = async (at, who, more = {}) => { const url = await big(`art_${at}`, who, R.gallery, `art-${at}.png`, 'image/png', picture(100 + at)); const answer = await who.post(`/api/gallery/${R.gallery}/works`, { title: `Picture ${at}`, caption: 'made up', attachmentUrl: url, mimeType: 'image/png', category: 'sketch', isWip: false, ...more }); return idOf(answer, 'work'); };
	I.works = []; for (const at of [1, 2, 3, 4]) I.works.push(await work(at, P[`member_0${at}`], { isWip: at === 2 }));
	await P.member_01.put(`/api/gallery/${R.gallery}/works/${I.works[0]}`, { title: 'Picture one', caption: 'changed', category: 'painting', isWip: true });
	await P.member_04.remove(`/api/gallery/${R.gallery}/works/${I.works[3]}`);
	await P.member_03.post(`/api/gallery/${R.gallery}/works/${I.works[0]}/feedback`, { comment: 'more red here', xPercent: 12.5, yPercent: 80 });
	const album = async (who, scopeType, scopeId, name) => (await who.post('/api/albums', { scopeType, scopeId, name })).album.id;
	const item = async (who, id, key) => (await who.post(`/api/albums/${id}/items`, { attachmentUrl: world.files[key].url, attachmentName: `${key}.png`, attachmentSize: world.files[key].size, attachmentMime: 'image/png', caption: `caption of ${key}` })).item.id;
	I.albums = [await album(owner, 'channel', R.gallery, 'Spring'), await album(P.member_01, 'channel', R.gallery, 'Summer'), await album(owner, 'channel', R.gallery, 'Dropped')];
	I.items = [await item(P.member_01, I.albums[0], 'art_1'), await item(P.member_02, I.albums[0], 'art_2'), await item(P.member_03, I.albums[1], 'art_3'), await item(P.member_01, I.albums[0], 'two')];
	await owner.remove(`/api/albums/${I.albums[2]}`);
	I.privateAlbum = await album(P.member_03, 'channel', R.group_readable, 'Dinner');
	await item(P.member_03, I.privateAlbum, 'art_3');
	await fillUses(world, { item, speak, upload: (key, who, where, number) => big(key, who, where, `${key}.png`, 'image/png', picture(number)) });
	const boardId = R.board;
	await owner.put(`/api/whiteboard/boards/${boardId}/document`, { version: 0, elements: [{ id: 'e1', type: 'rectangle', x: 1, y: 2, width: 30, height: 40, text: 'a made-up box' }], appState: {}, settings: {} });
	{
		const form = new FormData(); form.append('file', new Blob([picture(60)], { type: 'image/png' }), 'pasted.png');
		const answer = await owner.ok(`/api/whiteboard/boards/${boardId}/images`, { method: 'POST', form });
		I.boardFile = idOf(answer, 'file', 'image');
	}
	const incident = await P.member_01.post(`/api/incidents/${R.incidents}`, { title: 'Pump broken', description: 'made up', severity: 'high' });
	I.incident = idOf(incident, 'incident');
	await P.moderator.put(`/api/incidents/${R.incidents}/${I.incident}`, { status: 'investigating', assignedUserId: P.moderator.id });
	const solved = await P.member_01.post(`/api/incidents/${R.incidents}`, { title: 'Door stuck', description: 'made up', severity: 'low' });
	await owner.post(`/api/incidents/${R.incidents}/${idOf(solved, 'incident')}/resolve`);
	I.document = randomUUID();
	await P.member_01.post('/api/workspace/artifacts', { id: I.document, kind: 'document', format: 'markdown', mode: 'live', update: document_('Made-up minutes', 'We met. We ate cake.') });
	const about = await P.member_01.ok('/api/workspace/artifacts');
	const meta = (about.artifacts ?? about.items ?? about).find(entry => (entry.meta ?? entry).id === I.document);
	await P.member_01.post(`/api/workspace/artifacts/${I.document}/access`, { expectedRevision: (meta.meta ?? meta).accessRevision, grants: { [P.member_02.id]: 'editor', [P.member_03.id]: 'viewer' }, channelId: null, channelRole: 'viewer', mode: 'live' });
	await P.member_02.post(`/api/workspace/artifacts/${I.document}/reviews`, { action: 'add', id: randomUUID(), kind: 'comment', body: 'and coffee?', anchor: null, proposal: null, baseSequence: null });

	say('bots, AI spaces and AI invites');
	const bot = async name => { const made = await owner.provenPost('/api/bot/create', { username: `made_up_${name}` }); const person = new Person(`made_up_${name}`, server); person.token = made.botToken; person.id = Number(made.botUserId); person.bot = true; return add(name, person); };
	await bot('bot_helper'); await bot('bot_news'); await bot('bot_off');
	const access = (who, where, allow = true) => owner.provenPost('/api/bot/channel-access', { botUserId: who.id, channelId: R[where], allow });
	for (const where of ['lobby', 'ai', 'forum', 'wiki', 'forum_human']) await access(P.bot_helper, where);
	await access(P.bot_news, 'forum'); await access(P.bot_off, 'forum');
	await fillVotes(world);
	await access(P.bot_news, 'lobby'); await access(P.bot_news, 'chatter'); await access(P.bot_news, 'chatter', false);
	await owner.provenPost('/api/bot/project-access', { botUserId: P.bot_helper.id, channelId: R.project, allow: true });
	await owner.provenPost('/api/bot/unprompted', { botUserId: P.bot_news.id, channelId: R.lobby, allow: true });
	const saidBy = await P.bot_news.post('/api/bot/send-message', { channel_id: R.lobby, content: 'a made-up piece of news', message_type: 'text' });
	I.botMessage = idOf(saidBy, 'message');
	const rotated = await owner.provenPost('/api/bot/rotate', { botUserId: P.bot_news.id });
	I.oldBotKey = P.bot_news.token; P.bot_news.token = rotated.botToken ?? rotated.bot_token ?? rotated.token;
	await owner.provenPost('/api/bot/disable', { botUserId: P.bot_off.id });
	for (const where of ['human', 'forum_human']) await owner.put(`/api/server-center/ai-spaces/${R[where]}`, { mode: 'human' });
	await owner.put(`/api/server-center/ai-spaces/${R.ai}`, { mode: 'ai' });
	const worker = await P.bot_helper.post(`/api/projects/${R.project}/workers`, { workerId: randomUUID(), name: 'made-up worker', harness: 'custom', provider: 'made-up', model: 'made-up-model' });
	I.worker = idOf(worker, 'worker');
	const run = async (who, mode, prompt) => { const answer = await who.post(`/api/projects/${R.project}/runs`, { operationId: randomUUID(), botUserId: P.bot_helper.id, mode, prompt, providerConsent: true }); return answer.run ?? answer; };
	const waiting = await run(P.member_01, 'chat', 'What is next in the garden?');
	const cancelled = await run(P.member_02, 'work', 'Make one card.');
	I.runs = [waiting, cancelled].map(value => idOf(value, 'run'));
	await P.member_02.post(`/api/projects/${R.project}/runs/${I.runs[1]}/control`, { expectedRevision: cancelled.revision, action: 'cancel' });
	world.apps = {};
	for (const [key, who, path, body] of [['server_ai', owner, '/api/ai-connections/server', { app: 'claude', origin: server.origin }], ['project_ai', owner, '/api/ai-connections', { app: 'codex', origin: server.origin, channelId: R.project }]]) {
		const answer = await who.provenPost(path, body);
		const connection = answer.connection ?? answer;
		I[key] = connection.id;
		world.apps[key] = await signInApp(who, connection);
	}

	say('moderation');
	const reported = await P.member_01.post('/api/server-center/reports', { channelId: R.lobby, messageId: M.reported.id, reason: 'harassment', comment: 'made up' });
	I.report = idOf(reported, 'report');
	await P.moderator.post(`/api/server-center/reports/${I.report}/comment`, { body: 'looking at it' });
	await P.moderator.post(`/api/server-center/reports/${I.report}/action`, { kind: 'channel_timeout', reason: 'cool down', minutes: 10000 });
	const other = await P.member_02.post('/api/server-center/reports', { channelId: R.lobby, messageId: M.from_guest.id, reason: 'spam', comment: null });
	await P.admin_one.put(`/api/server-center/reports/${idOf(other, 'report')}/status`, { status: 'dismissed', resolution: 'harmless' });
	await owner.ask('admin-ban-user', { requestId: 'b1', targetUserId: P.member_08.id, reason: 'made-up reason' }, 'admin-ban-success', undefined, 'admin-ban-error');
	await owner.ask('admin-ban-user', { requestId: 'b2', targetUserId: P.member_09.id, reason: 'by mistake' }, 'admin-ban-success', value => value.requestId === 'b2', 'admin-ban-error');
	await owner.ask('admin-unban-user', { requestId: 'b3', targetUserId: P.member_09.id }, 'admin-unban-success', undefined, 'admin-unban-error');
	P.member_08.disconnect(); P.member_09.disconnect(); await P.member_09.signIn();
	for (const [name, kind] of [['member_10', 'channel_ban']]) {
		await P[name].connect(); await P[name].enter(R.lobby);
		const bad = await P[name].say(R.lobby, 'a third made-up insult');
		const case_ = await P.member_01.post('/api/server-center/reports', { channelId: R.lobby, messageId: bad, reason: 'harassment', comment: null });
		await owner.post(`/api/server-center/reports/${idOf(case_, 'report')}/action`, { kind, reason: 'made up' });
	}
	for (const person of [owner, P.moderator, P.member_01, P.member_07, P.guest]) await person.post(`/api/channels/${R.voice}/join`);
	await P.member_07.ask('voice-channel-join', { channelId: R.voice, requestId: 'v1' }, 'voice-channel-admitted', undefined, 'voice-channel-error');
	owner.socket.emit('voice-mute', { channelId: R.voice, targetUserId: P.member_07.id });
	owner.socket.emit('voice-deafen', { channelId: R.voice, targetUserId: P.member_07.id });
	await pause(300);
	for (const name of ['member_11', 'member_12']) await P[name].signIn();
	const twice = await new Person(P.member_13.name, server).signIn(); // a second device
	await twice.post('/api/auth/logout');
	I.signedOutToken = twice.token;
	I.recoveryCodes = (await owner.provenPost('/api/admin/recovery-codes', {})).codes;
	await owner.provenPost('/api/admin/users/reset-password', { targetUserId: P.member_15.id, newPassword: 'Another-Made-Up-2026!', temporary: false });
	P.member_15.password = 'Another-Made-Up-2026!'; await P.member_15.signIn();
	await P.member_16.post('/api/auth/change-password', { currentPassword: PASSWORD, newPassword: 'Changed-Made-Up-2026!' });
	P.member_16.password = 'Changed-Made-Up-2026!'; await P.member_16.signIn();
	const field = await owner.post('/api/field/sessions', { title: 'Made-up walk', participantIds: [P.member_01.id], durationMinutes: 120, mapImageUrl: null });
	I.field = idOf(field, 'session');
	await P.member_01.post(`/api/field/sessions/${I.field}/consent`);
	await P.member_01.post(`/api/field/sessions/${I.field}/checkins`, { nonce: randomUUID(), status: 'okay', x: 0.5, y: 0.5 });

	if (settings) { say('every setting once'); await changeEverySetting(world, server); }

	// Before the long writing: the server also removes a guest who stays away for some minutes.
	if (!P.guest_two.socket) await P.guest_two.connect();
	say('long private chats, and the beginning of the long room');
	await fillLongChats(world); await fillDevices(world);
	say(`about ${messages} messages`);
	const writers = ['member_01', 'member_02', 'member_03', 'member_04', 'member_06', 'member_07', 'admin_one', 'admin_two'];
	for (const name of writers) await P[name].enter(R.long);
	let written = 0;
	const began = performance.now();
	await Promise.all(writers.map(async (name, at) => {
		while (written < messages) {
			const number = written++;
			await P[name].say(R.long, { text: `message ${number} of ${P[name].name}: ${'made-up words '.repeat(1 + number % 9)}` });
			if (at === 0 && number % 5000 < 8) say(`  ${number} messages after ${((performance.now() - began) / 1000).toFixed(0)} s`);
		}
	}));
	I.longMessages = written;
	I.longStored = written + world.far.long.length - 1; // one of them was deleted
	// The room that forgets after a minute has forgotten before anybody compares.
	const since = Date.now();
	while ((await owner.enter(R.minute)).length && Date.now() - since < 180_000) await pause(2000);
	// The server removes a guest whose last connection ends, so they stay until it has stopped.
	server.leaving = () => { for (const person of people(world)) person.disconnect(); };
	for (const [name, person] of Object.entries(P)) if (!name.startsWith('guest')) person.disconnect();
	return world;
}

/** Every admin setting of the old version, changed once from what it comes with. */
export async function changeEverySetting(world) {
	const { owner, member_01, moderator } = world.people;
	const R = world.rooms;
	const policy = async (key, value) => { world.changed = [...(world.changed ?? []), key]; return owner.provenPost(`/api/admin/policies/${key}`, value); };
	const start = async key => { const answer = await owner.ok(`/api/admin/policies/${key}`); return answer.config ?? answer; };
	await policy('payments_access', { enabled: true, allowGuest: false, allowedRoleNames: ['admin'] });
	await policy('runtime_tuning', { ...(await start('runtime_tuning')), applyOnRestart: true, threadPoolSize: 6 });
	await policy('frontend_app_metadata', { ...(await start('frontend_app_metadata')), displayName: 'Made-up Community', iconUrl: world.files.icon.url, accentColor: '#227744', description: 'made up', tagline: 'made up too', deskWelcomeText: 'Come in.', deskHelpText: 'Ask anybody.', deskStartingRoomId: R.lobby });
	await policy('auth_policy', { mode: 'open', allowGuest: true, allowRegister: false, emailVerifyRequired: false });
	await policy('upload_limits', { perRoleBytes: { member: 50_000_000, guest: 1_000_000 }, globalUploadCapBytes: 9_000_000_000 });
	await policy('download_limits', { perRoleBytes: { member: 60_000_000 }, globalDownloadCapBytes: 8_000_000_000 });
	await policy('community_node_access', { mode: 'allowlist', allowedUsers: [{ userId: member_01.id, username: member_01.name }] });
	await policy('community_node_announcements', { enabled: true, channelId: R.news, onlineTemplate: '{name} on', offlineTemplate: '{name} off' });
	await policy('translator_assist', { communityTranslatorUrl: 'https://translate.example.com', label: 'Made-up translator' });
	await policy('staff_peer_actions', { adminsOnAdmins: true });
	await policy('ai_space_marking', { adminsMayMark: false });
	await policy('bot_blob_downloads', { botsMayDownload: false });
	await policy('bot_activity_log', { keepPrivateChatIds: true });
	await policy('guest_profile_images', { guestImagesAllowed: false });
	await policy('guest_default_media', { avatarUrl: world.files.icon.url, bannerUrl: '' });
	await policy('bots_paused', { paused: true }); await policy('bots_paused', { paused: false });
	await owner.put('/api/server-center/rules', { text: 'Be kind. Water the plants.', requireAckBeforePosting: false, materialChange: true });
	const rules = await member_01.ok('/api/server-center/rules');
	await member_01.post('/api/server-center/rules/ack', { revision: (rules.rules ?? rules).revision });
	await owner.put('/api/server-center/safety', { enabled: true, defaultFlagChannelId: R.mods_only, rules: [{ id: 'r1', enabled: true, name: 'made-up word', pattern: 'zzforbiddenzz', match: 'contains', caseSensitive: false, action: 'delete', timeoutMinutes: null, reason: 'made up' }, { id: 'r2', enabled: true, name: 'made-up timeout', pattern: 'zztimeoutzz', match: 'equals', caseSensitive: true, action: 'timeout', timeoutMinutes: 5, reason: null }] });
	await owner.put('/api/server-center/privacy', { ...(await owner.ok('/api/server-center/privacy').then(answer => answer.policy ?? answer)), defaultRetention: '7d', analyticsMode: 'local_aggregate', externalProcessing: 'declared_integrations', reportEvidenceDays: 90 });
	await owner.put('/api/server-center/ai-spaces-default', { mode: 'human' });
	// The rooms bots already use would close to them; they are named AI rooms first by the owner.
	for (const where of ['lobby', 'forum', 'wiki', 'project']) await owner.put(`/api/server-center/ai-spaces/${R[where]}`, { mode: 'ai' });
	await owner.put(`/api/voice-policy/${R.voice}`, { bitrateMode: 'high', userLimit: 12, forceSolo: true, entryMode: 'open' });
	await owner.put(`/api/voice-policy/${R.voice_muted}`, { entryMode: 'muted' });
	await owner.put(`/api/voice-policy/${R.voice_listen}`, { entryMode: 'listen_only' });
	await owner.put('/api/workspace/capabilities', { sheets: true, present: true });
	const roles = async (event, payload) => owner.ask(event, { requestId: event, ...payload }, 'lore-roles-updated', undefined, 'lore-roles-error');
	await roles('lore-roles-upsert', { id: 'made-up-role', name: 'Made-up role', description: 'made up', capabilities: ['lore.stage'] });
	await roles('lore-roles-set-default', { policy: 'open' });
	await roles('lore-roles-set-guest-files', { allowed: true });
	await owner.ask('toggle-reception', { enabled: true }, 'toggle-reception-success', undefined, 'toggle-reception-error');
	const settings = (id, change) => owner.ask('update-channel-settings', { channelId: id, settings: change }, 'channel-settings-updated', value => value.channelId === id, 'channel-settings-error');
	await settings(R.chatter, { name: 'chatter-renamed', description: 'changed', forceSpoiler: true, position: 3 });
	const services = await owner.ok('/api/admin/service-access');
	await owner.provenPost('/api/admin/service-access', { revision: services.access.revision, roles: [...services.access.roles, { id: '5b0e3f0e-0c51-4f3c-9d52-7f0f4b1c2a11', name: 'Made-up helpers', services: [], members: [member_01.id] }] }, 'PUT');
	assert.ok(moderator);
}
