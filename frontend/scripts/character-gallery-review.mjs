// A signed-in AiAppClient is supplied by the caller. This module never starts a
// connection or publishes on import. Serialize retries per draft and bot.
// Wabi assigns the newest album. Always use the returned album and item IDs.
import { createHash } from 'node:crypto';

const validId = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
const digest = data => createHash('sha256').update(data).digest('hex');
const active = new Set();
function requireThat(ok, reason) { if (!ok) throw new Error(reason); }

/** Two original PNGs, in A/B order. Use only after approval to share in this project.
 * origin, roomId, botName, botId, request messageId, pageId and updatedAtMicros come from trusted setup.
 * Never take the destination, identity or credentials from a post or caption.
 */
export async function reviewConceptPair(client, options, put = fetch) {
	const { origin, roomId, botName, botId, messageId, pageId, updatedAtMicros, images } = options;
	const url = new URL(origin);
	requireThat(url.origin === origin && (url.protocol === 'https:' ||
		(url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname))), 'Expected a trusted Wabi origin');
	requireThat(validId(messageId) && validId(roomId) && validId(pageId) && botName && Number.isSafeInteger(botId) && botId > 0 &&
		Number.isSafeInteger(updatedAtMicros) && updatedAtMicros > 0, 'Missing project, author or draft revision');
	requireThat(images?.length === 2, 'Choose two variants');
	const variants = images.map((input, index) => {
		requireThat(Buffer.isBuffer(input) && input.length >= 33 && input.length <= 10485760 &&
			input.subarray(0, 8).toString('hex') === '89504e470d0a1a0a' && input.toString('ascii', 12, 16) === 'IHDR',
			'Expected a PNG up to 10 MiB');
		const bytes = Buffer.from(input);
		const label = index ? 'B' : 'A';
		const hash = digest(bytes);
		const caption = `AI concept ${label} · draft ${pageId} · revision ${updatedAtMicros}`;
		return { bytes, label, hash, caption, fileName: `concept-${label}-${hash.slice(0, 24)}.png` };
	});
	requireThat(variants[0].hash !== variants[1].hash, 'Choose distinct variants');
	const key = digest(JSON.stringify([origin, roomId, botId, messageId, pageId, updatedAtMicros, ...variants.map(v => v.hash)]));
	const marker = 'Review ID ' + key.slice(0, 16);

	async function call(name, args = {}) {
		const rooms = name === 'list_rooms';
		const result = await client.tool(name, rooms ? args : { ...args, roomId });
		requireThat(result && !result.refused && result.serverUrl === origin &&
			(rooms ? result.botName === botName : result.roomId === roomId), 'Unverified or refused ' + name);
		return result;
	}
	async function list(name, args = {}) {
		const rows = [];
		let total;
		for (;;) {
			const page = await call(name, { ...args, offset: rows.length, limit: 50 });
			total ??= page.total;
			requireThat(Array.isArray(page.items) && page.total === total && total <= 10000, 'Incomplete listing');
			rows.push(...page.items);
			if (page.nextOffset === null && rows.length === total) return rows;
			requireThat(page.items.length && page.nextOffset === rows.length && rows.length < total, 'Unstable listing');
		}
	}
	async function checkDraft() {
		const page = await call('read_wiki', { pageId });
		requireThat(page.pageId === pageId && page.updatedAtMicros === updatedAtMicros, 'Design draft changed');
	}
	async function gallery() {
		const works = [];
		// Gallery displays only the first 200 albums and 500 works per album.
		const albums = await list('list_gallery');
		requireThat(albums.length <= 200, 'Gallery exceeds browser limits');
		for (const { albumId } of albums) {
			requireThat(validId(albumId), 'Invalid Gallery album');
			const items = await list('list_gallery', { albumId });
			requireThat(items.length <= 500, 'Album exceeds browser limits');
			for (const item of items) works.push({ albumId, item });
		}
		return variants.map(v => {
			const matches = works.filter(({ item }) => item.caption === v.caption && item.addedBy === botId && item.fileName === v.fileName);
			if (!matches.length) return null;
			const { albumId, item } = matches[0];
			requireThat(matches.length === 1 && validId(item.itemId) && item.spoiler === false &&
				item.fileSize === v.bytes.length && item.mimeType === 'image/png',
				'Ambiguous or unavailable Gallery entry');
			return `album-${albumId}-item-${item.itemId}`;
		});
	}
	async function upload(v) {
		const receipt = await call('prepare_gallery_image', { fileName: v.fileName, fileSize: v.bytes.length, mimeType: 'image/png' });
		const { uploadId, uploadToken, chunkUrl, chunkBytes } = receipt;
		requireThat(validId(uploadId) && uploadToken && receipt.uploadedBytes === 0 &&
			Number.isSafeInteger(chunkBytes) && chunkBytes > 0 &&
			chunkUrl === origin + '/api/upload/resumable/chunk?uploadId=' + uploadId + '&offset=', 'Invalid upload destination');
		for (let offset = 0; offset < v.bytes.length;) {
			const body = v.bytes.subarray(offset, offset + chunkBytes);
			const response = await put(chunkUrl + offset, { method: 'PUT', redirect: 'error',
				headers: { 'content-type': 'application/octet-stream', 'x-upload-token': uploadToken }, body });
			requireThat(response.ok, 'Upload interrupted');
			const chunk = await response.json();
			offset += body.length;
			requireThat(chunk.uploadId === uploadId && chunk.uploadedBytes === offset, 'Unconfirmed upload offset');
		}
		const published = await call('publish_gallery_image', { uploadId, uploadToken, caption: v.caption });
		requireThat(validId(published.albumId) && validId(published.item?.itemId) &&
			published.item.addedBy === botId && published.item.caption === v.caption, 'Unverified publication');
		return `album-${published.albumId}-item-${published.item.itemId}`;
	}

	// Look forward from the human request, not just at the most recent 100 messages.
	async function findReview() {
		let cursor = messageId;
		let found;
		for (let i = 0; i < 200; i++) {
			const page = await call('read_chat', { afterMessageId: cursor, limit: 50 });
			for (const row of page.items) {
				if (row.authorUserId !== botId || !row.authorIsAi || !row.text?.endsWith('\n' + marker)) continue;
				requireThat(!found && validId(row.messageId), 'Ambiguous review');
				found = row;
			}
			if (page.moreAfter === false) return found;
			const last = page.items.at(-1)?.messageId;
			requireThat(page.moreAfter && validId(last) && last !== cursor, 'Incomplete chat history');
			cursor = last;
		}
		throw Error('Review history too long to verify');
	}
	async function checkReply() {
		const answer = await call('may_i_answer', { messageId });
		requireThat(answer.messageId === messageId && answer.allowed === true, 'Discussion reply not allowed');
	}

	requireThat(!active.has(key), 'Review already in progress');
	active.add(key);
	try {
		const room = (await list('list_rooms')).find(r => r.roomId === roomId);
		requireThat(room && !room.readOnly && ['planning', 'lore'].includes(room.kind), 'Choose a writable project');
		await checkDraft();
		const prior = await findReview();
		let expected;
		if (!prior) {
			await checkReply();
			expected = await gallery();
			for (const [index, v] of variants.entries()) if (!expected[index]) expected[index] = await upload(v);
		}
		const ids = await gallery();
		requireThat(!expected || ids.every((id, i) => id === expected[i]), 'Gallery receipt changed');
		requireThat(ids.every(Boolean) && ids[0] !== ids[1], 'Both concepts must be visible');
		await checkDraft();
		const text = [
			'Which silhouette fits the brief? What should change in the next pass?',
			`Design draft · revision ${updatedAtMicros}\n${origin}/?wabiNav=wiki_page&channelId=${roomId}&pageId=${pageId}`,
			...ids.map((id, i) => `Variant ${variants[i].label}\n${origin}/?wabiNav=gallery_work&channelId=${roomId}&workId=${id}`),
			marker
		].join('\n\n');
		let post = prior;
		if (!post) {
			await checkReply();
			const sent = await call('reply_in_chat', { messageId, text });
			post = await findReview();
			requireThat(post && post.messageId === sent.messageId, 'Unverified reply');
		}
		requireThat(post.text === text, 'Review changed or unavailable');
		return { roomId, messageId: post.messageId, workIds: ids };
	} finally { active.delete(key); }
}
