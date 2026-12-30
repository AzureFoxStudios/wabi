// Fills an empty server with the demo world of night-crew.mjs, the way people would: with accounts,
// over the API and live connections of their own. Dates count from today.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { personOnline } from '../history-pages.mjs';
import { CARDS, CHAT, DRAWINGS, IN_THE_LOUD_ROOM, PAGES, PEOPLE, PRIVATE, ROOMS, SERVER, THREADS, WORKS } from './night-crew.mjs';

// Every picture is taken in the evening: the browser stands where it is nine now. Nothing pretends to be another time.
const hours = (21 - new Date().getUTCHours() + 36) % 24 - 12;
/** That place, by a name browsers know. These names count westwards. */
export const EVENING = hours ? `Etc/GMT${hours > 0 ? '-' : '+'}${Math.abs(hours)}` : 'UTC';

/** Noon there, so many days from today. */
export function day(days) {
	const there = new Date(Date.now() + hours * 3_600_000);
	return new Date(Date.UTC(there.getUTCFullYear(), there.getUTCMonth(), there.getUTCDate() + days, 12 - hours));
}

/** The answer, or an error when none comes: the server drops an event it cannot read without a word. */
const inTime = (answer, what) => {
	let late;
	return Promise.race([answer, new Promise((_, reject) => { late = setTimeout(() => reject(new Error(`${what}: no answer`)), 15_000); })]).finally(() => clearTimeout(late));
};

const file = (path) => readFile(new URL(path, import.meta.url));

/** The faces: squares cut out of our own drawings. */
async function faces(browser) {
	const context = await browser.newContext(), page = await context.newPage(), found = {};
	for (const [who, { face }] of Object.entries(PEOPLE)) {
		if (!face) continue;
		const [path, square, behind] = face;
		const picture = await page.evaluate(async ({ source, square, behind }) => {
			const image = new Image();
			image.src = source;
			await image.decode();
			const canvas = Object.assign(document.createElement('canvas'), { width: 256, height: 256 }), paper = canvas.getContext('2d');
			if (behind) { paper.fillStyle = behind; paper.fillRect(0, 0, 256, 256); }
			const [x, y, side] = square ?? [0, 0, image.naturalWidth];
			paper.drawImage(image, x, y, side, side, 0, 0, 256, 256);
			return canvas.toDataURL('image/webp', 0.92).split(',')[1];
		}, { source: `data:image/webp;base64,${(await file(path)).toString('base64')}`, square, behind });
		found[who] = Buffer.from(picture, 'base64');
	}
	await context.close();
	return found;
}

/**
 * `app` is what startApp gives. Gives back who is there (`people`), the ids of the rooms and of Theo's private
 * chats by name (`rooms`, `chats`: a chat with one person goes by that name) and ways to add more: `say`, `card`,
 * `upload`, `ask` for any other request and `tell` for any other live event.
 */
export async function fillWorld({ api, server, browser }) {
	const { origin } = server, everyone = Object.keys(PEOPLE), people = {}, online = {}, folders = {}, rooms = {}, chats = {}, said = {};
	const idOf = (room) => rooms[room] ?? chats[room] ?? room;

	const ask = async (path, who, body, method = body === undefined ? 'GET' : 'POST') => {
		const answer = await api(path, { token: people[who].token, body, method });
		assert(answer.status < 300, `${method} ${path} as ${who}: ${answer.status} ${JSON.stringify(answer.body)}`);
		return answer.body;
	};
	const bytes = async (path, who, method, body, headers = {}) => {
		const answer = await fetch(`${origin}/api${path}`, { method, headers: { Authorization: `Bearer ${people[who].token}`, ...headers }, body });
		assert(answer.ok, `${method} ${path} as ${who}: ${answer.status} ${await answer.clone().text()}`);
		return answer.json().catch(() => null);
	};
	/** Sends a live event and waits for one of its two answers. */
	const tell = (who, event, body, done, refused) => inTime(new Promise((resolve, reject) => {
		const { socket } = online[who];
		socket.once(done, resolve);
		socket.once(refused, ({ error, reason }) => reject(new Error(`${event} as ${who}: ${error ?? reason}`)));
		socket.emit(event, { requestId: randomUUID(), ...body });
	}), `${event} as ${who}`);
	/** Puts a file into a room. Gives back what a message or an album takes. */
	const upload = async (who, room, fileName, data, mimeType = 'image/webp', forAlbum = false) => {
		const { uploadId, uploadToken } = await ask('/upload/resumable/init', who, { fileName, fileSize: data.length, mimeType, channelId: idOf(room), forAlbum });
		await bytes(`/upload/resumable/chunk?uploadId=${uploadId}&offset=0`, who, 'PUT', data, { 'x-upload-token': uploadToken });
		const { fileUrl } = await ask('/upload/resumable/complete', who, { uploadId, uploadToken });
		return { fileUrl, fileName, fileSize: data.length };
	};
	const drawing = async (who, room, name, forAlbum) => { const [fileName, path] = DRAWINGS[name]; return upload(who, room, fileName, await file(path), 'image/webp', forAlbum); };

	/** Somebody writes in a room, with `files` (from `upload`) and `to`, the start of the message it answers. Gives back its id. */
	const say = async (who, room, text, { files = [], to, react = {} } = {}) => {
		const channelId = idOf(room);
		const replyTo = to && said[Object.keys(said).find((known) => known.startsWith(to))];
		// One file goes in the message itself, several in a list.
		const parcel = files.length > 1 ? { type: 'file', files } : files.length ? { type: 'file', ...files[0] } : {};
		const id = said[text] = await inTime(online[who].say(channelId, text, { ...parcel, ...(replyTo ? { replyTo } : {}) }), `"${text}" by ${who}`);
		for (const [emojiId, fans] of Object.entries(react)) for (const fan of fans) online[fan].socket.emit('add-emoji-reaction', { channelId, messageId: id, emojiId });
		return id;
	};
	/** A card in Driftwood. `due` is in days from today. */
	const card = (title, { status = 'todo', due = null, who = null, priority = 'medium', by = 'mira', checklist, ...more } = {}) => ask(`/projects/${rooms.Driftwood}/tasks`, by, {
		operationId: randomUUID(), title, status, priority, ...more,
		...(due === null ? {} : { dueDateMillis: day(due).getTime() }), ...(who ? { assigneeUserId: people[who].id } : {}),
		...(checklist ? { checklist: checklist.map(([title, done]) => ({ id: randomUUID(), title, done })) } : {})
	});

	// The first account owns the server and says how it starts: without rooms, and messages stay.
	const [owner] = everyone;
	for (const who of everyone) people[who] = await api.register(PEOPLE[who].name, { handle: who, ...(who === owner ? { communityName: SERVER.displayName, starterChannels: [], defaultRetention: 'forever' } : {}) });
	await ask('/server-center/owner-setup/done', owner, {});
	const looks = '/admin/policies/frontend_app_metadata', { config, defaults } = await ask(looks, owner);
	await ask(looks, owner, { ...defaults, ...config, ...SERVER });

	// Nobody is new here: the welcome page is done with.
	const pictures = await faces(browser);
	await Promise.all(everyone.map(async (who) => {
		const { name, color, status: statusMessage, bio } = PEOPLE[who];
		await ask('/server-center/reception/complete', who, {});
		online[who] = await personOnline(origin, people[who], name);
		let face = {};
		if (pictures[who]) {
			const form = new FormData();
			form.set('profilePicture', new Blob([pictures[who]], { type: 'image/webp' }), 'face.webp');
			face = { profilePicture: (await bytes('/upload-profile-picture', who, 'POST', form)).profilePictureUrl };
		}
		await tell(who, 'update-profile', { color, statusMessage, bio, ...face }, 'profile-updated', 'profile-update-failed');
	}));

	for (const [name, channel_type, description, folder] of ROOMS) {
		const { id } = await ask('/channels', owner, { name, channel_type, description, ...(folder ? { parent_id: folders[folder] } : {}) });
		if (channel_type === 'category') { folders[name] = id; continue; }
		rooms[name] = id;
		await Promise.all(everyone.filter((who) => who !== owner).map((who) => ask(`/channels/${id}/join`, who, {})));
	}
	await tell(owner, 'assign-role', { targetUserId: people.nora.id, roleName: 'moderator' }, 'assign-role-success', 'assign-role-error');

	for (const [title, status, due, who, priority, more] of CARDS) await card(title, { status, due, who, priority, ...more });

	const pages = {};
	for (const [orderIndex, [title, body, under]] of PAGES.entries()) {
		({ pageId: pages[title] } = await ask(`/wiki/${rooms.handbook}/pages`, 'nora', { title, body, orderIndex, ...(under ? { parentPageId: pages[under] } : {}) }));
	}

	const forum = `/forum/${rooms['bug-hunt']}/threads`;
	for (const { who, title, body, category, tags = [], up, replies } of THREADS) {
		const { post_id: thread } = await ask(forum, who, { title, body, category, tags });
		const votes = async (post, fans = []) => { for (const fan of fans) await ask(`${forum}/${thread}/posts/${post}/vote`, fan, { direction: 'up' }); };
		await votes(thread, up);
		for (const [by, text, more = {}] of replies) {
			const { post_id: reply } = await ask(`${forum}/${thread}/posts`, by, { body: text });
			await votes(reply, more.up);
			if (more.solves) await ask(`${forum}/${thread}/posts/${reply}/solution`, who, {});
		}
	}

	const { album } = await ask('/albums', 'sofia', { scopeType: 'channel', scopeId: rooms.sketches, name: 'sketches' });
	for (const [name, caption, who] of WORKS) {
		const { fileUrl, fileName, fileSize } = await drawing(who, 'sketches', name, true);
		await ask(`/albums/${album.id}/items`, who, { attachmentUrl: fileUrl, attachmentName: fileName, attachmentSize: fileSize, attachmentMime: 'image/webp', caption });
	}

	// A chat that a script writes is one the server can read. Everybody in it has to agree to that first.
	for (const { with: others, name, lines } of PRIVATE) {
		const targets = others.map((who) => `user-${people[who].id}`);
		const { channelId } = name
			? await tell('theo', 'create-group', { groupName: name, userIds: targets }, 'group-created', 'group-error')
			: await tell('theo', 'create-dm', { targetUserId: targets[0] }, 'dm-created', 'dm-error');
		chats[name ?? PEOPLE[others[0]].name] = channelId;
		for (const who of ['theo', ...others]) await ask(`/e2ee/channels/${channelId}/allow-server-readable`, who, null);
		for (const [who, text] of lines) await say(who, channelId, text);
	}

	for (const [room, lines] of Object.entries(CHAT)) {
		for (const [who, text, { file: one, files = one ? [one] : [], ...more } = {}] of lines) {
			await say(who, room, text, { ...more, files: await Promise.all(files.map((name) => drawing(who, room, name))) });
		}
	}
	for (const who of IN_THE_LOUD_ROOM) await tell(who, 'voice-channel-join', { channelId: rooms['Loud Room'], muted: false, deafened: false }, 'voice-channel-admitted', 'voice-channel-error');
	for (const [who, { away, gone }] of Object.entries(PEOPLE)) {
		if (away) online[who].socket.emit('set-presence', { presence: 'away' });
		if (gone) online[who].socket.disconnect();
	}
	return { people, rooms, chats, online, ask, tell, say, card, upload, drawing, day };
}
