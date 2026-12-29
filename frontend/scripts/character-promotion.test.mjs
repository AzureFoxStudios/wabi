import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { AiAppClient } from './ai-app-client.mjs';
import { previewCharacter, publishCharacter } from './character-promotion.mjs';

const schemas = ['whole-server', 'gallery-tools', 'tools', 'workflow-tools'].flatMap(name => {
	const raw = JSON.parse(readFileSync(new URL('../../core/crates/wabi-server/assets/ai_connect/' + name + '.json', import.meta.url)));
	return raw.tools ?? raw;
});
function contract(name, args) {
	const schema = schemas.find(s => s.name === name).inputSchema;
	for (const f of schema.required) assert(f in args, f);
	for (const [field, value] of Object.entries(args)) {
		if (field === 'roomId') continue;
		const rule = schema.properties[field];
		assert(rule, field);
		if (rule.pattern) assert.match(value, new RegExp(rule.pattern));
		if (rule.maxLength) assert(value.length <= rule.maxLength);
		if (rule.maximum) assert(value <= rule.maximum);
	}
}

function fixture() {
	const selection = {
		origin: 'https://fixture.invalid', roomId: 'ch_4', botId: 75, botName: 'studio',
		taskId: 'task_4', pageId: 'page_9', updatedAtMicros: 1777000900123456,
		operationId: '79a0dd73-804e-4175-a651-1b1572de7284', workId: 'album-alb_3-item-item_2',
		reason: 'The horned silhouette is easier to spot during a charge.'
	};
	const { origin, botName, botId, roomId, pageId, updatedAtMicros } = selection;
	const draft = '# Barbarian\n\nBuild rage with each strike.\n\n~~~json\n{"rage":10,"seed":42}\n~~~\n\nOpen question: stamina cost?';
	const items = ['A', 'B'].map((variant, i) => ({
		itemId: 'item_' + (i + 1), fileName: 'concept-' + variant + '-' + String(i).repeat(24) + '.png',
		caption: `AI concept ${variant} · draft ${pageId} · revision ${updatedAtMicros}`,
		addedBy: botId, spoiler: false, mimeType: 'image/png'
	}));
	const state = { selection, draft, items, page: { pageId, body: draft, updatedAtMicros }, writes: [], decisions: [], calls: [] };
	const client = new AiAppClient(origin);
	function result(name, args) {
		const rows = list => ({ items: list.slice(args.offset, args.offset + 1), total: list.length,
			nextOffset: args.offset + 1 < list.length ? args.offset + 1 : null });
		switch (name) {
			case 'list_rooms': return { botName, ...rows([{ roomId, kind: 'planning', readOnly: state.closed }]) };
			case 'read_wiki':
				assert.equal(args.pageId, pageId);
				return { ...state.page, offset: 0, nextOffset: state.cut ? 100 : null, totalCharacters: state.page.body.length };
			case 'list_gallery':
				assert.equal(args.albumId, 'alb_3');
				return rows(items);
			case 'list_decisions': return rows(state.decisions);
			case 'update_wiki':
				assert.equal(args.pageId, pageId);
				if (state.conflict) state.page.updatedAtMicros++;
				if (args.expectedUpdatedAtMicros !== state.page.updatedAtMicros) throw Error('Wiki conflict');
				state.writes.push(args);
				state.page = { pageId, body: args.body, updatedAtMicros: args.expectedUpdatedAtMicros + 1 };
				if (state.lost) throw Error('Reply lost');
				return state.page;
			default: assert.fail('Unexpected operation ' + name);
		}
	}
	client.rpc = async (method, { name, arguments: args }) => {
		assert.equal(method, 'tools/call');
		state.calls.push(name);
		contract(name, args);
		if (name !== 'list_rooms') assert.equal(args.roomId, roomId);
		if (name === state.deny) return { result: { isError: true, content: [{ text: 'Denied' }] } };
		const out = { serverUrl: origin, roomId, ...result(name, args) };
		return { result: { content: [{ text: JSON.stringify(out) }] } };
	};
	state.preview = () => previewCharacter(client, selection);
	state.publish = () => publishCharacter(client, selection);
	state.approved = async () => {
		const preview = await state.preview();
		contract('suggest_decision', preview.proposal);
		state.decisions.push({ ...preview.proposal, decisionId: preview.decisionId, channelId: roomId, suggestedByAi: true,
			suggestedByUserId: botId, state: 'approved', holds: true, decidedByUserId: 7, decidedAtMicros: updatedAtMicros + 1, revision: 2 });
		return preview;
	};
	return state;
}

test('human chooses B, preserves the draft, links the exact work and leaves A exploratory', async () => {
	const s = fixture();
	const preview = await s.approved();
	assert.equal(s.writes.length, 0);
	assert.ok(preview.body.startsWith(s.draft));
	assert.match(preview.body, /Variant B.*workId=album-alb_3-item-item_2/);
	assert.doesNotMatch(preview.body, /item_1|Variant A/);
	assert.ok(preview.body.includes(s.selection.reason));
	const receipt = await s.publish();
	assert.equal(receipt.approvedBy, 7);
	assert.equal(s.page.body, preview.body);
	assert.equal(s.writes[0].expectedUpdatedAtMicros, s.selection.updatedAtMicros);
	assert.equal(s.items.length, 2);
	assert.deepEqual(await s.publish(), receipt);
	assert.equal(s.writes.length, 1);
});
test('AI-only, declined, replaced, stale or cross-project approvals fail closed', async () => {
	for (const edit of [{ state: 'suggested' }, { state: 'declined' }, { holds: false }, { decidedByUserId: null },
		{ decidedByUserId: 75 }, { replacedByDecisionId: 'new' }, { channelId: 'other' }, { revision: 3 }, { decisionId: 'other' }]) {
		const s = fixture();
		await s.approved();
		Object.assign(s.decisions[0], edit);
		await assert.rejects(s.publish(), /approval|Missing/);
		assert.equal(s.writes.length, 0);
	}
});
test('the approved variant, page, reason, body and related card cannot be substituted', async () => {
	for (const edit of [s => s.selection.workId = 'album-alb_3-item-item_1', s => s.selection.reason = 'Other',
		s => s.selection.taskId = 'other', s => s.page.body += 'changed', s => s.page.updatedAtMicros++,
		s => s.items[1].caption = 'different page', s => s.items[1].spoiler = true, s => s.items[1].addedBy = 1,
		s => s.items.pop(), s => s.cut = true, s => s.closed = true]) {
		const s = fixture();
		await s.approved();
		edit(s);
		await assert.rejects(s.publish());
		assert.equal(s.writes.length, 0);
	}
});
test('revocation and Wiki write conflicts are never retried automatically', async () => {
	for (const changes of [{ deny: 'list_gallery' }, { deny: 'list_decisions' }, { deny: 'update_wiki' }, { conflict: true }]) {
		const s = fixture();
		await s.approved();
		Object.assign(s, changes);
		await assert.rejects(s.publish(), /Refused|conflict/);
		assert.equal(s.writes.length, 0);
		assert.ok(s.calls.filter(n => n === 'update_wiki').length <= 1);
	}
});
test('reconcile a lost response without a second revision, reject later edits', async () => {
	const s = fixture();
	await s.approved();
	s.lost = true;
	await assert.rejects(s.publish(), /lost/);
	await s.publish();
	s.page.body = 'Changed pitch\n' + s.page.body;
	await assert.rejects(s.publish(), /does not match/);
	assert.equal(s.writes.length, 1);
});
test('a later round needs fresh evidence and approval and revises the same character page', async () => {
	const s = fixture();
	await s.approved();
	const first = await s.publish();
	const firstBody = s.page.body;
	s.selection.updatedAtMicros = first.updatedAtMicros;
	s.selection.operationId = 'cf6811e0-38b3-495b-b5ff-7db27526f2d5';
	s.selection.workId = 'album-alb_3-item-item_3';
	s.selection.reason = 'A wider hood makes the new shield readable.';
	s.items.push({ ...s.items[0], itemId: 'item_3', caption: 'AI concept A · draft page_9 · revision ' + first.updatedAtMicros });
	await assert.rejects(s.publish(), /Missing list_decisions/);
	await s.approved();
	const second = await s.publish();
	assert.equal(second.pageId, first.pageId);
	assert.notEqual(second.decisionId, first.decisionId);
	assert.equal(s.writes.length, 2);
	assert.equal(s.writes[1].expectedUpdatedAtMicros, first.updatedAtMicros);
	assert.ok(s.page.body.startsWith(firstBody));
	assert.match(s.page.body.slice(firstBody.length), /Variant A.*item_3/);
	assert.equal(s.calls.includes('create_wiki'), false);
});
