// Fills an empty server with the demo world of night-crew.mjs, the way people would: with accounts,
// over the API and live connections of their own. Dates count from today.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { personOnline } from '../history-pages.mjs';
import * as crew from './night-crew.mjs';

const { DRAWINGS, PEOPLE, SERVER } = crew;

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

/** What the app of somebody says about its keys when they come into a voice room (docs/architecture/CALL_LOCK.md). Without it they have an
 *  older app, and the room is open because of them. These people say nothing there, so the keys themselves may go. */
async function callCard(channelId, id) {
	const { subtle } = globalThis.crypto, text = (bytes) => Buffer.from(bytes).toString('base64');
	const pair = (name, uses) => subtle.generateKey({ name, namedCurve: 'P-256' }, false, uses);
	const made = await Promise.all([pair('ECDH', ['deriveBits']), pair('ECDSA', ['sign', 'verify']), pair('ECDH', ['deriveBits'])]);
	const [enc, sign, call] = await Promise.all(made.map(async ({ publicKey }) => text(await subtle.exportKey('raw', publicKey)))), device = randomUUID();
	const signed = `wabi-call-v1|${JSON.stringify(['wabi-call-hello-v1', `channel:${channelId}`, `user-${id}`, device, enc, sign, call])}`;
	const sig = text(await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, made[1].privateKey, Buffer.from(signed)));
	return JSON.stringify({ hello: { v: 1, device, enc, sign, call, sig } });
}

/** Draws in the browser, on a page of its own: a square cut out of one of our drawings, or the drawing as a pencil sketch. */
async function easel(browser) {
	const context = await browser.newContext(), page = await context.newPage();
	const draw = async (path, how) => Buffer.from(await page.evaluate(async ({ source, square, behind, sketch }) => {
		const image = new Image();
		image.src = source;
		await image.decode();
		const [x, y, side] = square ?? [0, 0, image.naturalWidth], whole = sketch ? { width: image.naturalWidth, height: image.naturalHeight } : { width: 256, height: 256 };
		const canvas = Object.assign(document.createElement('canvas'), whole), paper = canvas.getContext('2d');
		if (sketch) {
			// Grey, then lighter by its own blurred negative: what stays are the lines.
			for (const [filter, over] of [['grayscale(1)', 'source-over'], ['grayscale(1) invert(1) blur(5px)', 'color-dodge']]) { Object.assign(paper, { filter, globalCompositeOperation: over }); paper.drawImage(image, 0, 0); }
			Object.assign(paper, { filter: 'none', globalCompositeOperation: 'multiply', fillStyle: '#efe6d2' });
			paper.fillRect(0, 0, canvas.width, canvas.height);
		} else {
			if (behind) { paper.fillStyle = behind; paper.fillRect(0, 0, 256, 256); }
			paper.drawImage(image, x, y, side, side, 0, 0, 256, 256);
		}
		return canvas.toDataURL('image/webp', 0.92).split(',')[1];
	}, { source: `data:image/webp;base64,${(await file(path)).toString('base64')}`, ...how }), 'base64');
	return { draw, close: () => context.close() };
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
		const send = () => api(path, { token: people[who].token, body, method });
		let answer = await send();
		// A sign-in lasts 15 minutes, a tour takes longer.
		if (answer.status === 401) { Object.assign(people[who], await api.signIn(people[who].name)); answer = await send(); }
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
	const desk = await easel(browser), pictures = {};
	for (const [who, { face }] of Object.entries(PEOPLE)) if (face) pictures[who] = await desk.draw(face[0], { square: face[1], behind: face[2] });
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

	for (const [name, channel_type, description, folder] of crew.ROOMS) {
		const { id } = await ask('/channels', owner, { name, channel_type, description, ...(folder ? { parent_id: folders[folder] } : {}) });
		if (channel_type === 'category') { folders[name] = id; continue; }
		rooms[name] = id;
		await Promise.all(everyone.filter((who) => who !== owner).map((who) => ask(`/channels/${id}/join`, who, {})));
	}
	await tell(owner, 'assign-role', { targetUserId: people.nora.id, roleName: 'moderator' }, 'assign-role-success', 'assign-role-error');

	const cards = {};
	for (const [title, status, due, who, priority, more] of crew.CARDS) cards[title] = await card(title, { status, due, who, priority, ...more });

	const wiki = async (room, who, list) => {
		const pages = {};
		for (const [orderIndex, [title, body, under]] of list.entries()) {
			({ pageId: pages[title] } = await ask(`/wiki/${rooms[room]}/pages`, who, { title, body, orderIndex, ...(under ? { parentPageId: pages[under] } : {}) }));
		}
	};
	const forum = async (room, threads) => {
		const top = `/forum/${rooms[room]}/threads`;
		for (const { who, title, body, category, tags = [], up, replies } of threads) {
			const { post_id: thread } = await ask(top, who, { title, body, category, tags });
			const votes = async (post, fans = []) => { for (const fan of fans) await ask(`${top}/${thread}/posts/${post}/vote`, fan, { direction: 'up' }); };
			await votes(thread, up);
			for (const [by, text, more = {}] of replies) {
				const { post_id: reply } = await ask(`${top}/${thread}/posts`, by, { body: text });
				await votes(reply, more.up);
				if (more.solves) await ask(`${top}/${thread}/posts/${reply}/solution`, who, {});
			}
		}
	};
	const gallery = async (room, works) => {
		const { album } = await ask('/albums', 'sofia', { scopeType: 'channel', scopeId: rooms[room], name: room });
		for (const [name, caption, who] of works) {
			const { fileUrl, fileName, fileSize } = await drawing(who, room, name, true);
			await ask(`/albums/${album.id}/items`, who, { attachmentUrl: fileUrl, attachmentName: fileName, attachmentSize: fileSize, attachmentMime: 'image/webp', caption });
		}
	};
	await wiki('handbook', 'nora', crew.PAGES);
	await forum('bug-hunt', crew.THREADS);
	await gallery('sketches', crew.WORKS);
	await wiki('Driftwood', 'jun', crew.PROJECT_PAGES);
	await forum('Driftwood', crew.PROJECT_THREADS);
	await gallery('Driftwood', crew.PROJECT_WORKS);

	const project = `/projects/${rooms.Driftwood}`, make = (what, who, body) => ask(`${project}/${what}`, who, { operationId: randomUUID(), ...body });
	for (const [question, answer, reason, who, open] of crew.DECISIONS) await make('decisions', who, { question, answer, reason, approve: !open });
	for (const { who, drawing: name, card: about, checks, says, ...work } of crew.REVIEWS) {
		const [fileName, path] = DRAWINGS[name] ?? [];
		const items = name ? [
			{ label: 'Sketch', role: 'before', link: (await upload(who, 'Driftwood', `sketch-of-${fileName}`, await desk.draw(path, { sketch: true }))).fileUrl },
			{ label: 'Finished', role: 'after', link: (await drawing(who, 'Driftwood', name)).fileUrl }
		] : [];
		let { reviewId, revision } = await make('reviews', who, { ...work, items, checks: checks.map(([name, result, note]) => ({ name, result, note })), taskId: cards[about]?.taskId });
		for (const [by, verdict, note] of says) ({ revision } = await ask(`${project}/reviews/${reviewId}/verdicts`, by, { expectedRevision: revision, verdict, note }));
	}
	await desk.close();
	for (const [name, trigger, card] of crew.AUTOMATIONS) await make('automations', owner, { name, trigger: { ...trigger, ...(trigger.weekdays ? { utcOffsetMinutes: hours * 60 } : {}) }, card: { description: '', ...card }, turnOn: true });
	for (const [who, state, title, note] of crew.AT_WORK) await ask(`${project}/workroom/me`, who, { state, note, ...(title ? { taskId: cards[title].taskId } : { freeFor: 1 }) });
	const { who: tired, to, card: given, ...offer } = crew.HANDOVER;
	await make('handovers', tired, { ...offer, taskId: cards[given].taskId, toUserId: people[to].id });

	// The AI has a key of its own. It takes a card that is nobody's.
	const proof = { 'X-Stepup-Token': await api.stepup(people[owner].token) };
	const asOwner = async (path, body) => { const answer = await api(path, { token: people[owner].token, headers: proof, body }); assert(answer.status < 300, `${path}: ${answer.status} ${JSON.stringify(answer.body)}`); return answer.body; };
	const { botUserId, botToken } = await asOwner('/bot/create', { username: crew.HELPER.name });
	await asOwner('/bot/project-access', { botUserId, channelId: rooms.Driftwood, allow: true });
	const asHelper = async (path, body) => { const answer = await api(`${project}${path}`, { headers: { Authorization: `Bot ${botToken}` }, body }); assert(answer.status < 300, `${path}: ${answer.status} ${JSON.stringify(answer.body)}`); };
	const { taskId, revision } = await card(crew.HELPER.card, { by: 'iris' });
	await asHelper(`/tasks/${taskId}/claim`, { expectedRevision: revision });
	await asHelper('/workroom/me', { state: 'working', taskId, note: crew.HELPER.note });

	const now = Date.now(), boardId = `channel:${rooms.Driftwood}`, layerId = 'layer-default', by = people.iris.id;
	await ask(`/whiteboard/boards/${encodeURIComponent(boardId)}/document`, 'iris', {
		boardId, version: 0, updatedAt: now, activeLayerId: layerId, viewport: { x: 0, y: 0, zoom: 1 }, canvasBgColor: '#f7f4ec', meta: { updatedAt: now, updatedBy: by },
		layers: [{ id: layerId, name: 'Main', kind: 'content', visible: true, locked: false, opacity: 1, order: 0, createdAt: now, updatedAt: now, blendMode: 'source-over', mode: 'vector' }],
		elements: crew.BOARD.map(([type, [x, y, width, height], look], zIndex) => ({ id: randomUUID(), type, x, y, width, height, zIndex, layerId, rotation: 0, opacity: 1, strokeColor: '#111111', strokeWidth: 4, fillColor: 'transparent', createdBy: String(by), updatedAt: now, locked: false, ...look }))
	}, 'PUT');

	const { rules } = await ask('/server-center/rules', owner, { text: crew.RULES, requireAckBeforePosting: false, materialChange: true }, 'PUT');
	await Promise.all(everyone.map((who) => ask('/server-center/rules/ack', who, { revision: rules.revision })));
	const roles = '/server-center/community-roles', roleId = (role) => `community-${role}`;
	await ask(roles, owner, { expectedRevision: (await ask(roles, owner)).revision, roles: crew.ROLES.map(([id, name, description]) => ({ id: roleId(id), name, description, selfAssignable: true })) }, 'PUT');
	for (const [who, has] of Object.entries(crew.HAS_ROLES)) await ask(`/server-center/members/${people[who].id}/roles`, owner, { roleIds: has.map(roleId) }, 'PUT');

	const { of: him, yes, asks } = crew.FRIENDS;
	for (const who of [...yes, asks]) await ask('/friends/requests', who, { user_id: people[him].id });
	for (const request of (await ask('/friends', him)).incoming) if (yes.some((who) => people[who].id === request.user_id)) await ask(`/friends/requests/${request.id}/accept`, him, null);

	// A chat that a script writes is one the server can read. Everybody in it has to agree to that first.
	for (const { with: others, name, lines } of crew.PRIVATE) {
		const targets = others.map((who) => `user-${people[who].id}`);
		const { channelId } = name
			? await tell('theo', 'create-group', { groupName: name, userIds: targets }, 'group-created', 'group-error')
			: await tell('theo', 'create-dm', { targetUserId: targets[0] }, 'dm-created', 'dm-error');
		chats[name ?? PEOPLE[others[0]].name] = channelId;
		for (const who of ['theo', ...others]) await ask(`/e2ee/channels/${channelId}/allow-server-readable`, who, null);
		for (const [who, text] of lines) await say(who, channelId, text);
	}

	for (const [room, lines] of Object.entries(crew.CHAT)) {
		for (const [who, text, { file: one, files = one ? [one] : [], ...more } = {}] of lines) {
			await say(who, room, text, { ...more, files: await Promise.all(files.map((name) => drawing(who, room, name))) });
		}
	}
	const { who: upset, room, about, ...report } = crew.REPORT;
	await ask('/server-center/reports', upset, { ...report, channelId: rooms[room], messageId: said[about] });
	/** Where everybody is while the pictures are taken. */
	const takeSeat = async (who) => {
		const loud = rooms['Loud Room'];
		if (crew.IN_THE_LOUD_ROOM.includes(who)) await tell(who, 'voice-channel-join', { channelId: loud, muted: false, deafened: false, lock: await callCard(loud, people[who].id) }, 'voice-channel-admitted', 'voice-channel-error');
		if (PEOPLE[who].away) online[who].socket.emit('set-presence', { presence: 'away' });
	};
	for (const who of everyone) {
		const { socket } = online[who];
		await takeSeat(who);
		if (PEOPLE[who].gone) { socket.disconnect(); continue; }
		// A sign-in lasts 15 minutes and a tour takes longer. Then the server hangs up, and they sign in again and sit down where they were.
		socket.on('disconnect', async (reason) => {
			if (reason === 'io client disconnect') return;
			try {
				socket.disconnect(); // no attempts with the old sign-in
				Object.assign(people[who], await api.signIn(PEOPLE[who].name)); // the old renewal goes with the old sign-in
				socket.auth = { token: people[who].token };
				const back = new Promise((resolve) => socket.once('init', resolve));
				socket.once('connect', () => socket.emit('join', PEOPLE[who].name));
				socket.connect();
				await back;
				await takeSeat(who);
			} catch { /* the server has stopped */ }
		});
	}
	return { people, rooms, chats, online, ask, tell, say, card, upload, drawing, day };
}

/**
 * Notes and the planner live in the browser of whoever writes them, not on the server. This puts Theo's there,
 * once for each browser, when one of the two is opened.
 */
export async function fillOwnThings(page) {
	const at = (days, hour) => day(days).getTime() + (hour - 12) * 3_600_000;
	await page.evaluate(async ({ notes, scratch, events, tasks, diary }) => {
		const mark = 'wabi-pictures:own-things';
		if (localStorage.getItem(mark)) return;
		localStorage.setItem(mark, '1');
		const [{ LocalNotebook }, { captureNotebookOwner }, planner, { flushBusinessStorage }] = await Promise.all([import('/src/lib/notes/db.ts'), import('/src/lib/notes/scope.ts'), import('/src/lib/business/store.ts'), import('/src/lib/business/deviceStorage.ts')]);
		const book = new LocalNotebook(await captureNotebookOwner());
		for (const [title, text, pinned = false] of notes) { const note = await book.create(title, text); if (pinned) await book.save(note.id, note.revision, { pinned }); }
		const pad = await book.getScratchpad();
		await book.save(pad.id, pad.revision, { text: scratch });
		for (const event of events) planner.addCalendarEvent(event);
		for (const task of tasks) planner.addTodo(task);
		for (const entry of diary) planner.addDiaryEntry(entry);
		await flushBusinessStorage();
	}, {
		notes: crew.NOTES, scratch: crew.SCRATCH,
		events: crew.EVENTS.map(([days, from, to, title, color, weekly]) => ({ title, startDate: at(days, from), endDate: at(days, to), allDay: false, color, createdBy: 'theo', ...(weekly ? { recurring: { frequency: 'weekly', interval: 1 } } : {}) })),
		tasks: crew.TASKS.map(([title, status, days, priority]) => ({ title, status, priority, createdBy: 'theo', ...(days === null ? {} : { dueDate: at(days, 12) }) })),
		diary: crew.DIARY.map(([days, mood, content]) => ({ date: at(days, 22), mood, content, createdBy: 'theo', isPrivate: true }))
	});
}
