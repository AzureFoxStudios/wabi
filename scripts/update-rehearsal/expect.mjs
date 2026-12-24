// What the NEW version has to show about the things fill-more.mjs put in, to
// the number. A comparison tells that something changed; this tells that it
// changed to the right thing.

/** Votes as the old version counts them: every press. */
export const asPresses = ({ presses }) => ({ up: presses.filter(([, way]) => way === 'up').length, down: presses.filter(([, way]) => way === 'down').length });

/** As the new version stores them, and as the old one shows them after going back: the last vote of each account, bots too. */
export function asAccounts({ presses }) {
	const last = new Map(presses), score = { up: 0, down: 0 };
	for (const way of last.values()) score[way]++;
	return score;
}

/**
 * As the new one does: one vote for each person, the last; one more for all bots
 * (here they are all the owner's), the one that was given or changed last; none of an AI in a human space.
 */
export function asVoters({ room, presses }, world) {
	const last = new Map();
	presses.forEach(([who, way], at) => { if (last.get(who)?.way !== way) last.set(who, { way, at }); });
	const score = { up: 0, down: 0, ai_up: 0, ai_down: 0, left_out: false };
	let bots;
	for (const [who, vote] of last) {
		if (!world.people[who]?.bot) { score[vote.way]++; continue; }
		if (room === 'forum_human') { score.left_out = true; continue; }
		if (!(bots?.at > vote.at)) bots = vote;
	}
	if (bots) { score[bots.way]++; score[`ai_${bots.way}`]++; }
	return score;
}

const show = value => JSON.stringify(value);
const VOTES = { presses: asPresses, accounts: asAccounts, voters: asVoters };

/**
 * Everything that is not as it was put in, in words. `counted`: how votes are to be
 * counted (above); `voters` is the new version, which also has to show the rest.
 * Several of them: any will do. `more`: people wrote in the long room since, nobody knows exactly how much.
 */
export function notAsPutIn(world, seen, counted, { more } = {}) {
	const wrong = new Set(), newer = counted === 'voters';
	const has = (what, ok, found) => { if (!ok) wrong.add(found === undefined ? what : `${what}: ${show(found)}`); };
	for (const [post, vote] of Object.entries(world.votes)) {
		// After a crash the old version shows either its own count or the newer one, by the snapshot it finds.
		const wanted = [counted].flat().map(how => VOTES[how](vote, world)), forum = `/api/forum/${world.rooms[vote.room]}/threads`;
		let shown = 0;
		for (const [who, mine] of Object.entries(seen)) for (const door of [forum, `${forum}/${vote.thread}/posts`]) {
			const { body } = mine[door] ?? {};
			const found = [Array.isArray(body) ? body : body?.posts ?? body?.threads ?? []].flat().find(entry => (entry.post_id ?? entry.id) === post);
			if (!found) continue;
			shown++;
			const is = { up: found.votes_up, down: found.votes_down, ...(newer ? { ai_up: found.ai_votes_up, ai_down: found.ai_votes_down, left_out: found.ai_votes_left_out } : {}) };
			has(`${who} sees the votes on ${post} (${vote.room}) as ${wanted.map(show).join(' or ')}`, wanted.some(one => show(is) === show(one)), is);
			if (!newer) continue;
			has(`nobody's vote on ${post} is unknown`, found.unattributed_up + found.unattributed_down === 0, [found.unattributed_up, found.unattributed_down]);
			const last = vote.presses.filter(([voter]) => voter === who).at(-1)?.[1] ?? null;
			has(`${who} is told their own vote on ${post} (${last})`, (found.my_vote ?? null) === last, found.my_vote);
		}
		has(`somebody sees ${post} in ${vote.room}`, shown > 0);
	}
	for (const [album, { order, added }] of Object.entries(world.fresh?.albums ?? {})) for (const [who, mine] of Object.entries(seen)) {
		const { status, body } = mine[`/api/albums/${album}/items`] ?? {};
		if (status !== 200) continue;
		// The old version shows the order that was chosen, without the pictures added since.
		const wanted = newer ? order : order.filter(id => !added.includes(id)), is = body.items.map(({ id }) => id);
		has(`${who} sees the pictures of ${album} in the order ${show(wanted)}`, show(is) === show(wanted), is);
	}
	if (!newer) return [...wrong];
	const long = seen.member_01.live.rooms.long;
	has(`the long room pages back to its very first message (${world.ids.longStored} stored)`, more ? long.count >= world.ids.longStored : long.count === world.ids.longStored, long.count);
	const [first, , changed, , removed, , liked, , pinned] = world.far.long;
	has('the first message ever written there', long.all[first]?.text === 'line 0 of long', long.all[first]?.text);
	has('a changed one far back', long.all[changed]?.text === 'line 2 of long, changed', long.all[changed]?.text);
	has('a removed one far back stays away', !long.all[removed]);
	has('a reaction far back', Object.keys(long.all[liked]?.reactions ?? {}).length === 1, long.all[liked]?.reactions);
	has('a pin far back is in the list of pins', Boolean(long.pins[pinned]), Object.keys(long.pins));
	has('the pins of the lobby', Object.keys(seen.member_01.live.rooms.lobby.pins).length >= 2, Object.keys(seen.member_01.live.rooms.lobby.pins));
	for (const [room, ids] of Object.entries(world.far)) {
		const order = ids.filter((_, at) => at !== 4 || !['long', 'dm_readable'].includes(room));
		const shown = Object.keys(seen.member_01.live.rooms[room].all).filter(id => order.includes(id));
		has(`the lines of ${room} come in the order they were written`, show(shown) === show(order), `${shown.length} of ${order.length}, or in another order`);
	}
	return [...wrong];
}

/** How many rows the first start of the new version adds and changes when it counts the votes once more. */
export function voteRows(world) {
	const posts = [...Object.values(world.votes), ...Object.values(world.votesGone ?? {})];
	return { added: posts.reduce((sum, { presses }) => sum + new Map(presses).size, 0), changed: posts.filter(vote => show(asPresses(vote)) !== show(asAccounts(vote))).length };
}
