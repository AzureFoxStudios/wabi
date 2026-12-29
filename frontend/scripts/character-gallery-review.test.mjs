import { test } from 'node:test';
import assert from 'node:assert/strict';
import { crc32, deflateSync } from 'node:zlib';
import { readFileSync } from 'node:fs';
import { AiAppClient } from './ai-app-client.mjs';
import { reviewConceptPair } from './character-gallery-review.mjs';

// Tiny original RGBA sprites. A has a wide hood and B has tall ears.
function sprite(hood) {
	const rows = Buffer.alloc(256 * 1025);
	for (let j = 0; j < 256; j++) for (let i = 0; i < 256; i++) {
		const x = i >> 4, y = j >> 4;
		const dx = Math.abs(x - 7.5);
		const head = y < 9 && (hood ? dx < 7 && y >= 2 : dx < 5 && (y >= 4 || dx > 3));
		const coat = y >= 9 && dx < (y - 5) / 2;
		if (head || coat) rows.writeUInt32BE(y === 6 && dx === 1.5 ? 0xffffffff :
			coat ? 0x202442ff : hood ? 0x1a938eff : 0xb44c70ff, j * 1025 + 1 + i * 4);
	}
	function chunk(name, data) {
		const bytes = Buffer.alloc(12 + data.length);
		bytes.writeUInt32BE(data.length);
		bytes.write(name, 4);
		data.copy(bytes, 8);
		bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4);
		return bytes;
	}
	return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'),
		chunk('IHDR', Buffer.from('00000100000001000806000000', 'hex')),
		chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}

const schemas = ['whole-server', 'gallery-tools', 'tools'].flatMap(file => {
	const data = JSON.parse(readFileSync(new URL('../../core/crates/wabi-server/assets/ai_connect/' + file + '.json', import.meta.url)));
	return data.tools ?? data;
});
function fixture() {
	const options = { origin: 'https://fixture.invalid', roomId: 'ch_4', botName: 'studio',
		botId: 75, messageId: 'ask_1', pageId: 'page_9', updatedAtMicros: 1777000900123456, images: [sprite(true), sprite(false)] };
	const { origin, roomId, botName, botId, pageId } = options;
	const state = { items: [], messages: [], chunks: 0, preparations: 0, revision: options.updatedAtMicros };
	const client = new AiAppClient(origin);
	const sessions = new Map();
	const receipt = { serverUrl: origin, roomId };
	const page = (rows, offset = 0) => ({ items: rows.slice(offset, offset + 1), total: rows.length,
		nextOffset: rows.length > offset + 1 ? offset + 1 : null });
	function tool(name, args) {
		const schema = schemas.find(s => s.name === name)?.inputSchema;
		assert.ok(schema, name);
		for (const field of Object.keys(args)) assert(field === 'roomId' || field in schema.properties, field);
		for (const field of schema.required ?? []) assert(field in args, field);
		if (name === 'list_rooms') return { serverUrl: origin, botName, ...page([{ roomId, kind: 'planning', readOnly: state.closed }]) };
		assert.equal(args.roomId, roomId);
		switch (name) {
			case 'read_wiki': return { ...receipt, pageId, updatedAtMicros: state.revision };
			case 'list_gallery': return { ...receipt, ...page(args.albumId ? state.items :
				[{ albumId: 'alb_3' }], args.offset) };
			case 'may_i_answer':
				assert.equal(args.messageId, 'ask_1');
				return { ...receipt, messageId: args.messageId, allowed: !state.muted };
			case 'read_chat': {
				const rows = [{ messageId: 'other', authorUserId: 1, text: 'Another message' }, ...state.messages];
				const offset = args.afterMessageId === 'ask_1' ? 0 : rows.findIndex(m => m.messageId === args.afterMessageId) + 1;
				return { ...receipt, ...page(rows, offset), moreAfter: offset + 1 < rows.length };
			}
			case 'prepare_gallery_image': {
				const uploadId = 'u_' + ++state.preparations;
				sessions.set(uploadId, { ...args, data: Buffer.alloc(0) });
				return { ...receipt, chunkUrl: (state.foreign ?? origin) + '/api/upload/resumable/chunk?uploadId=' + uploadId + '&offset=',
					uploadId, uploadToken: 'fixtureSecret', uploadedBytes: 0, chunkBytes: 48 };
			}
			case 'publish_gallery_image': {
				const { fileName, mimeType, fileSize, data } = sessions.get(args.uploadId);
				assert.equal(args.uploadToken, 'fixtureSecret');
				assert.deepEqual(data, options.images[fileName.startsWith('concept-A') ? 0 : 1]);
				const item = { itemId: 'item_' + (state.items.length + 1), fileName, mimeType, fileSize,
					caption: args.caption, spoiler: false, addedBy: botId };
				state.items.push(item);
				if (state.drift) state.revision++;
				return { ...receipt, item, albumId: state.wrongAlbum ? 'other' : 'alb_3' };
			}
			case 'reply_in_chat': {
				assert.equal(state.items.length, 2);
				assert.equal(args.messageId, 'ask_1');
				state.messages.push({ text: args.text, authorIsAi: true, messageId: 'msg_3', authorUserId: botId });
				state.body = args.text;
				return { ...receipt, messageId: 'msg_3' };
			}
			default: assert.fail(name);
		}
	}
	client.rpc = async (method, params) => {
		assert.equal(method, 'tools/call');
		if (state.deny === params.name) return { result: { isError: true, content: [{ text: 'Denied' }] } };
		const out = tool(params.name, params.arguments);
		if (state.lost === params.name) { state.lost = null; throw Error('Response lost'); }
		return { result: { content: [{ text: JSON.stringify(out) }] } };
	};
	async function put(url, init) {
		const u = new URL(url);
		assert.equal(u.origin, origin);
		assert.equal(init.method, 'PUT');
		assert.equal(init.redirect, 'error');
		assert.equal(init.headers['x-upload-token'], 'fixtureSecret');
		const uploadId = u.searchParams.get('uploadId');
		const session = sessions.get(uploadId);
		assert.equal(Number(u.searchParams.get('offset')), session.data.length);
		if (++state.chunks === state.failChunk) return { ok: false };
		session.data = Buffer.concat([session.data, init.body]);
		return Response.json({ uploadId, uploadedBytes: session.data.length });
	}
	return { state, options, run: () => reviewConceptPair(client, options, put) };
}

test('two Gallery works, one Discussion, Wabi links, no token or attachment in the post', async () => {
	const { state, options, run } = fixture();
	const first = await run();
	assert.deepEqual(await run(), first);
	assert.equal(state.preparations, 2);
	assert.equal(state.items.length, 2);
	assert.equal(state.messages.length, 1);
	assert.ok(state.chunks > 2);
	assert.doesNotMatch(state.body, /fixtureSecret|upload|data:|\.png/i);
	assert.match(state.body, /1777000900123456/);
	const refs = state.body.split('\n').filter(line => line.startsWith('https://'));
	assert.deepEqual(refs, [options.origin + '/?wabiNav=wiki_page&channelId=ch_4&pageId=page_9',
		...['1', '2'].map(n => options.origin + '/?wabiNav=gallery_work&channelId=ch_4&workId=album-alb_3-item-item_' + n)]);
});
for (const lost of ['publish_gallery_image', 'reply_in_chat']) test('reconcile after losing ' + lost, async () => {
	const { state, run } = fixture();
	state.lost = lost;
	await assert.rejects(run(), /Response lost/);
	await run();
	assert.equal(state.preparations, 2);
	assert.equal(state.items.length, 2);
	assert.equal(state.messages.length, 1);
});
test('interrupted second upload keeps the first, then retries only the missing work', async () => {
	const { state, run, options } = fixture();
	state.failChunk = Math.ceil(options.images[0].length / 48) + 1;
	await assert.rejects(run(), /interrupted/);
	assert.equal(state.items.length, 1);
	assert.equal(state.messages.length, 0);
	await run();
	assert.equal(state.items.length, 2);
	assert.equal(state.preparations, 3);
});
test('closed, stale, wrong origin, server denial and invalid input fail closed', async () => {
	for (const setup of [{ closed: true }, { muted: true }, { revision: 1 }, { foreign: 'https://other.invalid' },
		{ deny: 'read_chat' }, { deny: 'publish_gallery_image' }]) {
		const { state, run } = fixture();
		Object.assign(state, setup);
		await assert.rejects(run(), /writable|allowed|changed|destination|refused/);
		assert.equal(state.items.length + state.messages.length, 0);
		if (state.foreign) assert.equal(state.chunks, 0);
	}
	const { options, run, state } = fixture();
	options.images[1] = Buffer.alloc(50);
	await assert.rejects(run(), /PNG/);
	assert.equal(state.preparations, 0);
});
test('no reply on revision drift, no resurrection after removal, no concurrent double send', async () => {
	const { state, run } = fixture();
	state.drift = true;
	await assert.rejects(run(), /changed/);
	assert.equal(state.messages.length, 0);
	const next = fixture();
	const first = next.run();
	await assert.rejects(next.run(), /in progress/);
	await first;
	next.state.items.pop();
	await assert.rejects(next.run(), /visible/);
	assert.equal(next.state.preparations, 2);
});

test('an unexpected album or a denied reply cannot redirect the review', async () => {
	const moved = fixture();
	moved.state.wrongAlbum = true;
	await assert.rejects(moved.run(), /receipt changed/);
	assert.equal(moved.state.messages.length, 0);
	const denied = fixture();
	denied.state.deny = 'reply_in_chat';
	await assert.rejects(denied.run(), /refused/);
	assert.equal(denied.state.messages.length, 0);
	denied.state.deny = null;
	await denied.run();
	assert.equal(denied.state.preparations, 2);
	assert.equal(denied.state.messages.length, 1);
});
