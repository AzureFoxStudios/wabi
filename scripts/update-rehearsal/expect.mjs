// What both versions have to show about the things fill-more.mjs and use-new.mjs
// put in, to the number. A comparison tells that something changed; this tells that it
// changed to the right thing.

/**
 * One vote for each person, the last; one more for all bots (here they are all the
 * owner's), the one that was given or changed last; none of an AI in a human space.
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

/**
 * Everything that is not as it was put in, in words. `more`: people wrote in the
 * long room since, nobody knows exactly how much.
 */
export function notAsPutIn(world, seen, { more } = {}) {
	const wrong = new Set();
	const has = (what, ok, found) => { if (!ok) wrong.add(found === undefined ? what : `${what}: ${show(found)}`); };
	for (const [post, vote] of Object.entries(world.votes)) {
		const wanted = asVoters(vote, world), forum = `/api/forum/${world.rooms[vote.room]}/threads`;
		let shown = 0;
		for (const [who, mine] of Object.entries(seen)) for (const door of [forum, `${forum}/${vote.thread}/posts`]) {
			const { body } = mine[door] ?? {};
			const found = [Array.isArray(body) ? body : body?.posts ?? body?.threads ?? []].flat().find(entry => (entry.post_id ?? entry.id) === post);
			if (!found) continue;
			shown++;
			const is = { up: found.votes_up, down: found.votes_down, ai_up: found.ai_votes_up, ai_down: found.ai_votes_down, left_out: found.ai_votes_left_out };
			has(`${who} sees the votes on ${post} (${vote.room}) as ${show(wanted)}`, show(is) === show(wanted), is);
			has(`nobody's vote on ${post} is unknown`, found.unattributed_up + found.unattributed_down === 0, [found.unattributed_up, found.unattributed_down]);
			const last = vote.presses.filter(([voter]) => voter === who).at(-1)?.[1] ?? null;
			has(`${who} is told their own vote on ${post} (${last})`, (found.my_vote ?? null) === last, found.my_vote);
		}
		has(`somebody sees ${post} in ${vote.room}`, shown > 0);
	}
	for (const [album, { order }] of Object.entries(world.fresh?.albums ?? {})) for (const [who, mine] of Object.entries(seen)) {
		const { status, body } = mine[`/api/albums/${album}/items`] ?? {};
		if (status !== 200) continue;
		const is = body.items.map(({ id }) => id);
		has(`${who} sees the pictures of ${album} in the order ${show(order)}`, show(is) === show(order), is);
	}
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
