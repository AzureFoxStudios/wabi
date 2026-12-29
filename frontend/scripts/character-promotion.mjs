// Companion to character-gallery-review.mjs. No network on import.
// 1. Show preview.body and preview.proposal to the reviewer.
// 2. Submit only proposal to suggest_decision if requested. A person uses
//    Project Decisions to approve it. This module has no approval operation.
// 3. Pass the original selection to publishCharacter after that decision.
// Never supply room, origin, bot identity or operation ID from generated text.
import { createHash } from 'node:crypto';

function check(value, reason) { if (!value) throw new Error(reason); }
const id = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
const positive = value => Number.isSafeInteger(value) && value > 0;
const hash = value => createHash('sha256').update(value).digest('hex');

export const previewCharacter = (client, selection) => promotion(client, selection, false);
export const publishCharacter = (client, selection) => promotion(client, selection, true);

async function promotion(client, selection, publish) {
	const { origin, botName, botId, roomId, pageId, updatedAtMicros, workId, operationId, reason, taskId } = selection;
	check(new URL(origin).origin === origin && /^https:\/\//.test(origin), 'Expected a trusted HTTPS origin');
	check([roomId, pageId, taskId].every(id) && positive(updatedAtMicros) && positive(botId) && botName, 'Invalid project or draft');
	check(typeof operationId === 'string' && /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(operationId), 'Use a stable operation UUID');
	check(typeof reason === 'string' && reason.length <= 500 && reason.trim() && reason === reason.trim() &&
		!/[\p{Cc}\p{Cf}]/u.test(reason) && !reason.includes('`'), 'Use one plain line of rationale');
	const parts = typeof workId === 'string' && /^album-([\w-]{1,128})-item-([\w-]{1,128})$/.exec(workId);
	check(parts && workId.split('-item-').length === 2, 'Invalid Gallery work');
	const [, albumId, itemId] = parts;
	const decisionId = 'decision_' + operationId.replaceAll('-', '');

	async function call(name, args) {
		const rooms = name === 'list_rooms';
		const response = await client.tool(name, rooms ? args : { ...args, roomId });
		check(response && !response.refused && response.serverUrl === origin &&
			(rooms ? response.botName === botName : response.roomId === roomId), 'Refused or unverified ' + name);
		return response;
	}
	async function find(name, args, field, expected, cap) {
		let offset = 0, total, found;
		do {
			const page = await call(name, { ...args, offset, limit: 50 });
			total ??= page.total;
			check(Array.isArray(page.items) && total === page.total && positive(total) && total <= cap, 'Missing or incomplete ' + name);
			for (const item of page.items) if (item[field] === expected) {
				check(!found, 'Ambiguous ' + name);
				found = item;
			}
			offset += page.items.length;
			check(page.items.length && offset <= total && page.nextOffset === (offset < total ? offset : null), 'Changed ' + name);
		} while (offset < total);
		check(found, 'Missing ' + name);
		return found;
	}

	const room = await find('list_rooms', {}, 'roomId', roomId, 10000);
	check(!room.readOnly && ['planning', 'lore'].includes(room.kind), 'Project is not writable');
	const page = await call('read_wiki', { pageId });
	check(page.pageId === pageId && positive(page.updatedAtMicros) && page.offset === 0 &&
		page.nextOffset === null && typeof page.body === 'string' && page.body.length === page.totalCharacters, 'Incomplete page');
	const work = await find('list_gallery', { albumId }, 'itemId', itemId, 500);
	const variant = /^concept-([AB])-[0-9a-f]{24}\.png$/.exec(work.fileName)?.[1];
	check(variant && work.addedBy === botId && work.spoiler === false && work.mimeType === 'image/png' &&
		work.caption === `AI concept ${variant} · draft ${pageId} · revision ${updatedAtMicros}`, 'Work does not match this draft');

	const link = `${origin}/?wabiNav=gallery_work&channelId=${roomId}&workId=${workId}`;
	const section = [
		'## Approved concept',
		`[Variant ${variant}](${link})`,
		'Reason: `' + reason + '`',
		`Draft ${pageId} · revision ${updatedAtMicros} · card ${taskId} · decision ${decisionId}`
	].join('\n\n');
	// Keep the pitch, graph, stats, unresolved questions and earlier selections intact.
	const suffix = '\n\n' + section;
	const retry = page.updatedAtMicros > updatedAtMicros && page.body.endsWith(suffix);
	check(page.updatedAtMicros === updatedAtMicros || (publish && retry), 'Draft changed. Preview again.');
	const body = retry ? page.body : page.body + suffix;
	check(body.length <= 16000, 'Page exceeds the Wiki update limit');
	const proposal = {
		operationId, taskId,
		question: `Publish variant ${variant} on Wiki page ${pageId}?`,
		answer: `Use ${work.fileName} from ${link}`,
		reason,
		source: `Draft ${pageId} · revision ${updatedAtMicros} · page SHA-256 ${hash(body)}`
	};
	if (!publish) return { body, proposal, decisionId };

	// Only a server-returned, current human approval of this exact proposal counts.
	// The server alone enforces human identity and the final Wiki revision check.
	const decision = await find('list_decisions', {}, 'decisionId', decisionId, 10000);
	check(decision.channelId === roomId && decision.holds === true && decision.state === 'approved' &&
		!decision.replacedByDecisionId && decision.revision === 2 && decision.suggestedByAi === true &&
		decision.suggestedByUserId === botId && positive(decision.decidedByUserId) &&
		decision.decidedByUserId !== botId && positive(decision.decidedAtMicros), 'Human approval required');
	for (const field of ['taskId', 'question', 'answer', 'reason', 'source']) {
		check(decision[field] === proposal[field], 'Approval does not match this preview');
	}
	const saved = retry ? page : await call('update_wiki', { pageId, expectedUpdatedAtMicros: updatedAtMicros, body });
	check(saved.pageId === pageId && positive(saved.updatedAtMicros) && saved.updatedAtMicros > updatedAtMicros, 'Unverified Wiki update');
	return { pageId, workId, decisionId, approvedBy: decision.decidedByUserId, updatedAtMicros: saved.updatedAtMicros };
}
