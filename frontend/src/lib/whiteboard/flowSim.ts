import type { FlowMap, FlowPart, FlowPath } from './flowMap';

// ---------------------------------------------------------------------------
// One round of a flow map. Nothing here knows about Svelte, canvas or boards.
//
// How a round works:
//  - Every count is read first, then everything moves at once. What arrives in
//    a round can only leave in the next one.
//  - A source makes up to `rate` things. What no link takes is not made.
//  - A step collects per link, and works once in a round when every input is
//    full and everything it gives fits. It works whole or not at all.
//  - Too little for every link: shared evenly in whole things. What is left
//    over goes one each in link id order, and that order moves on every round.
//  - A full store takes nothing. What leaves it in the same round counts as room.
//    Steps come first there, because they cannot give a part of what they make.
// ---------------------------------------------------------------------------

/** After this many growing rounds in a row a store is piling up. */
export const PILING_ROUNDS = 10;

export interface FlowState {
	round: number;
	/** How many each store, exit and goal has. */
	have: Map<string, number>;
	/** How many a step has already collected, by the link they came along. */
	held: Map<string, number>;
	/** Growing rounds in a row, per store. */
	grew: Map<string, number>;
	/** What went along each link in the last round. */
	moved: Map<string, number>;
}

const counts = (part: FlowPart) => part.role === 'store' || part.role === 'exit' || part.role === 'goal';

export function startFlow(map: FlowMap): FlowState {
	const have = new Map<string, number>();
	for (const part of map.parts.values()) if (counts(part)) have.set(part.id, part.role === 'store' ? part.start : 0);
	return { round: 0, have, held: new Map(), grew: new Map(), moved: new Map() };
}

/** Even whole shares of `available`; the odd ones go one each, starting at `turn`. */
export function shareOut(available: number, wants: readonly number[], turn: number): number[] {
	const given = wants.map(() => 0);
	let left = available;
	let open = wants.map((_, i) => i).filter((i) => wants[i] > 0);
	while (left > 0 && open.length) {
		const each = Math.floor(left / open.length);
		if (each === 0) {
			const from = turn % open.length;
			for (let i = 0; i < left; i++) given[open[(from + i) % open.length]] += 1;
			break;
		}
		for (const i of open) {
			const give = Math.min(each, wants[i] - given[i]);
			given[i] += give;
			left -= give;
		}
		open = open.filter((i) => given[i] < wants[i]);
	}
	return given;
}

/** `null` when the caps never settle: only possible in tight loops of full stores with huge amounts. */
function settle(map: FlowMap, state: FlowState, reuseRoom: boolean): { flow: Map<string, number>; works: Set<string> } | null {
	const works = new Set<string>();
	const cap = new Map<string, number>();
	const heldOn = (link: FlowPath) => state.held.get(link.id) ?? 0;
	const haveIn = (part: FlowPart) => state.have.get(part.id) ?? (part.role === 'store' ? part.start : 0);
	for (const link of map.links) cap.set(link.id, link.amount);
	for (const part of map.parts.values()) {
		if (part.role !== 'step') continue;
		const ins = map.ins.get(part.id) ?? [];
		if (ins.length && map.outs.get(part.id)?.length && ins.every((link) => heldOn(link) >= link.amount)) works.add(part.id);
	}

	const flow = new Map<string, number>();
	const passes = reuseRoom ? 200 : Infinity;
	for (let pass = 0; pass < passes; pass++) {
		// What would leave each part, given what is still allowed.
		for (const part of map.parts.values()) {
			const outs = map.outs.get(part.id);
			if (!outs) continue;
			if (part.role === 'step') {
				for (const link of outs) flow.set(link.id, works.has(part.id) ? link.amount : 0);
				continue;
			}
			const given = shareOut(part.role === 'source' ? part.rate : haveIn(part), outs.map((link) => cap.get(link.id)!), state.round);
			outs.forEach((link, i) => flow.set(link.id, given[i]));
		}

		// Steps first: one that cannot put everything down does not work this round.
		let stopped = false;
		const roomIn = (part: FlowPart): number => {
			if (part.role !== 'store') return Infinity;
			const leaving = reuseRoom ? (map.outs.get(part.id) ?? []).reduce((sum, link) => sum + flow.get(link.id)!, 0) : 0;
			return Math.max(0, part.limit - haveIn(part) + leaving);
		};
		const roomOn = (link: FlowPath): number =>
			Math.max(0, link.amount - heldOn(link) + (reuseRoom && works.has(link.to) ? link.amount : 0));
		const isStep = (id: string) => map.parts.get(id)!.role === 'step';
		for (const part of map.parts.values()) {
			const ins = map.ins.get(part.id);
			if (!ins) continue;
			let room = roomIn(part);
			for (let i = 0; i < ins.length; i++) {
				const link = ins[(state.round + i) % ins.length];
				if (!isStep(link.from) || !works.has(link.from)) continue;
				const fits = part.role === 'step' ? roomOn(link) >= link.amount : room >= link.amount;
				if (fits) room -= link.amount;
				else {
					works.delete(link.from);
					stopped = true;
				}
			}
		}
		if (stopped) continue;

		// Then everything else shares the room that is left.
		let shrunk = false;
		const lower = (link: FlowPath, to: number) => {
			if (flow.get(link.id)! <= to) return;
			cap.set(link.id, to);
			shrunk = true;
		};
		for (const part of map.parts.values()) {
			const ins = map.ins.get(part.id);
			if (!ins) continue;
			const loose = ins.filter((link) => !isStep(link.from));
			if (part.role === 'step') {
				for (const link of loose) lower(link, roomOn(link));
				continue;
			}
			let room = roomIn(part);
			if (room === Infinity) continue;
			for (const link of ins) if (isStep(link.from)) room -= flow.get(link.id)!;
			const wants = loose.map((link) => flow.get(link.id)!);
			if (wants.reduce((sum, n) => sum + n, 0) <= room) continue;
			const given = shareOut(room, wants, state.round);
			loose.forEach((link, i) => lower(link, given[i]));
		}
		if (!shrunk) return { flow, works };
	}
	return null;
}

/** The next round. Same map and same state always give the same result. */
export function step(map: FlowMap, state: FlowState): FlowState {
	const { flow, works } = settle(map, state, true) ?? settle(map, state, false)!;
	const next: FlowState = { round: state.round + 1, have: new Map(), held: new Map(), grew: new Map(), moved: new Map() };
	const sum = (links: FlowPath[] | undefined) => (links ?? []).reduce((total, link) => total + flow.get(link.id)!, 0);

	for (const part of map.parts.values()) {
		if (part.role === 'step') {
			for (const link of map.ins.get(part.id) ?? []) {
				const held = (state.held.get(link.id) ?? 0) - (works.has(part.id) ? link.amount : 0) + flow.get(link.id)!;
				if (held > 0) next.held.set(link.id, held);
			}
		} else if (counts(part)) {
			const before = state.have.get(part.id) ?? (part.role === 'store' ? part.start : 0);
			const now = before + sum(map.ins.get(part.id)) - sum(map.outs.get(part.id));
			next.have.set(part.id, now);
			if (part.role === 'store' && now > before) next.grew.set(part.id, (state.grew.get(part.id) ?? 0) + 1);
		}
	}
	for (const [id, n] of flow) if (n > 0) next.moved.set(id, n);
	return next;
}

export function pilingUp(state: FlowState): Set<string> {
	return new Set([...state.grew].filter(([, rounds]) => rounds >= PILING_ROUNDS).map(([id]) => id));
}
