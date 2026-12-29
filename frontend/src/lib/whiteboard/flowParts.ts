import type { BoardElement, FlowLinkElement, FlowNodeElement, FlowRole } from './elementTypes';
import { generateElementId } from './elementTypes';
import { FLOW_NODE_HEIGHT, FLOW_NODE_WIDTH, flowRate } from './flowMap';

// ---------------------------------------------------------------------------
// New parts, new links, and the ready-made maps.
// ---------------------------------------------------------------------------

const base = (layerId: string, zIndex: number) => ({
	id: generateElementId(),
	rotation: 0,
	zIndex,
	layerId,
	opacity: 1,
	strokeColor: '#1f2937',
	strokeWidth: 2,
	fillColor: 'transparent',
	createdBy: '',
	updatedAt: Date.now(),
	locked: false
});

/** A part with its middle at (cx, cy). */
export function newFlowNode(role: FlowRole, label: string, cx: number, cy: number, layerId: string, zIndex: number): FlowNodeElement {
	return {
		...base(layerId, zIndex),
		type: 'flow-node',
		role,
		label,
		x: cx - FLOW_NODE_WIDTH / 2,
		y: cy - FLOW_NODE_HEIGHT / 2,
		width: FLOW_NODE_WIDTH,
		height: FLOW_NODE_HEIGHT,
		...(role === 'source' ? { rate: 1 } : role === 'store' ? { start: 0 } : {})
	};
}

/**
 * Out of a source goes what it makes. The place that is stored is only for apps that do not know
 * links: a point inside the first part, so that nothing there grows because of it.
 */
export function newFlowLink(from: FlowNodeElement, to: FlowNodeElement, zIndex: number, amount = from.role === 'source' ? Math.max(1, flowRate(from)) : 1): FlowLinkElement {
	return {
		...base(from.layerId, zIndex),
		type: 'flow-link',
		fromId: from.id,
		toId: to.id,
		amount,
		x: from.x + from.width / 2,
		y: from.y + from.height / 2,
		width: 0,
		height: 0
	};
}

// ---------------------------------------------------------------------------
// Ready-made maps
// ---------------------------------------------------------------------------

export const FLOW_STARTERS = ['cards', 'ai', 'members', 'game'] as const;
export type FlowStarter = (typeof FLOW_STARTERS)[number];

/** Column and row on the grid the map is laid out on. */
type Place = [key: string, role: FlowRole, col: number, row: number, more?: Partial<Pick<FlowNodeElement, 'start' | 'limit' | 'rate'>>];
type Join = [from: string, to: string, amount: number, resource?: string];

/** The keys are also the last part of the names' translations: `wb.flow_starter_part_<key>`. */
const STARTERS: Record<FlowStarter, { parts: Place[]; links: Join[] }> = {
	// More goes into "In progress" than comes out: 2 on the last link has to be 3.
	cards: {
		parts: [['ideas', 'source', 0, 0, { rate: 3 }], ['todo', 'store', 1, 0], ['doing', 'store', 2, 0], ['done', 'goal', 3, 0]],
		links: [['ideas', 'todo', 3, 'cards'], ['todo', 'doing', 3, 'cards'], ['doing', 'done', 2, 'cards']]
	},
	ai: {
		parts: [['tokens', 'source', 0, 0, { rate: 5 }], ['allowance', 'store', 1, 0, { start: 20, limit: 50 }], ['requests', 'source', 0, 1, { rate: 2 }], ['waiting', 'store', 1, 1], ['ai_work', 'step', 2, 0.5], ['answers', 'goal', 3, 0.5]],
		links: [['tokens', 'allowance', 5, 'tokens'], ['allowance', 'ai_work', 10, 'tokens'], ['requests', 'waiting', 2, 'requests'], ['waiting', 'ai_work', 1, 'request'], ['ai_work', 'answers', 1, 'answer']]
	},
	members: {
		parts: [['visitors', 'source', 0, 0, { rate: 5 }], ['lobby', 'store', 1, 0], ['left', 'exit', 1, 1.2], ['joined', 'store', 2, 0], ['quiet', 'exit', 2, 1.2], ['active', 'goal', 3, 0]],
		links: [['visitors', 'lobby', 5, 'people'], ['lobby', 'joined', 2, 'people'], ['lobby', 'left', 3, 'people'], ['joined', 'active', 1, 'person'], ['joined', 'quiet', 1, 'person']]
	},
	// Tools go back into the forest, and nobody has a use for the stones.
	game: {
		parts: [['forest', 'source', 0, 0, { rate: 4 }], ['wood', 'store', 1, 0], ['stones', 'store', 1, 1.2], ['workshop', 'step', 2, 0], ['tools', 'store', 3, 0], ['trade', 'step', 3, 1.2], ['gold', 'goal', 2, 1.2]],
		links: [['forest', 'wood', 3, 'wood'], ['forest', 'stones', 1, 'stone'], ['wood', 'workshop', 3, 'wood'], ['workshop', 'tools', 1, 'tool'], ['tools', 'trade', 1, 'tool'], ['trade', 'gold', 5, 'gold']]
	}
};

/** A ready-made map around (cx, cy). `name` and `thing` give the words in the reader's language. */
export function buildStarter(starter: FlowStarter, cx: number, cy: number, zIndex: number, name: (key: string) => string, thing: (key: string) => string): BoardElement[] {
	const { parts, links } = STARTERS[starter];
	const stepX = FLOW_NODE_WIDTH + 140;
	const stepY = FLOW_NODE_HEIGHT + 66;
	const midCol = Math.max(...parts.map(([, , col]) => col)) / 2;
	const midRow = Math.max(...parts.map(([, , , row]) => row)) / 2;
	const nodes = new Map<string, FlowNodeElement>();
	parts.forEach(([key, role, col, row, more], i) => {
		nodes.set(key, { ...newFlowNode(role, name(key), cx + (col - midCol) * stepX, cy + (row - midRow) * stepY, '', zIndex + i), ...more });
	});
	const joins = links.map(([from, to, amount, resource], i): FlowLinkElement => ({
		...newFlowLink(nodes.get(from)!, nodes.get(to)!, zIndex + parts.length + i, amount),
		...(resource ? { resource: thing(resource) } : {})
	}));
	return [...nodes.values(), ...joins];
}
