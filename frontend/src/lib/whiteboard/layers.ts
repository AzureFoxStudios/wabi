import type { WhiteboardLayer, WhiteboardLayerKind } from './boardTypes';
import { layerAllowsNewContent } from './layerEditingLocks';

export const DEFAULT_WHITEBOARD_LAYER_ID = 'layer-default';
/** Nobody adds more: older apps show only the lowest 32, and their next save drops the rest. What a board has stays. */
export const MAX_WHITEBOARD_LAYERS = 32;

export const WHITEBOARD_BLEND_MODES = [
	'source-over',
	'multiply',
	'screen',
	'overlay',
	'darken',
	'lighten',
	'soft-light',
	'hard-light',
	'difference',
	'exclusion'
] as const;

export const BLEND_MODE_LABELS: Record<string, string> = {
	'source-over': 'Normal',
	multiply: 'Multiply',
	screen: 'Screen',
	overlay: 'Overlay',
	darken: 'Darken',
	lighten: 'Lighten',
	'soft-light': 'Soft Light',
	'hard-light': 'Hard Light',
	difference: 'Difference',
	exclusion: 'Exclusion'
};

function humanizeBlendMode(mode: string): string {
	return mode
		.replace(/[-_]+/g, ' ')
		.replace(/\s+/g, ' ')
		.trim()
		.split(' ')
		.map((word) => (word ? word[0].toUpperCase() + word.slice(1) : word))
		.join(' ');
}

export function blendModeLabel(mode: string): string {
	return BLEND_MODE_LABELS[mode] || humanizeBlendMode(mode);
}

export function clampLayerOpacity(opacity: number): number {
	return Math.max(0, Math.min(1, opacity));
}

export function createLayerId(base: string): string {
	const normalized = base
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '');
	const suffix = Math.random().toString(36).slice(2, 7);
	return `layer-${normalized || 'group'}-${suffix}`;
}

export function createDefaultWhiteboardLayer(now = Date.now()): WhiteboardLayer {
	return {
		id: DEFAULT_WHITEBOARD_LAYER_ID,
		name: 'Main',
		kind: 'content',
		visible: true,
		locked: false,
		opacity: 1,
		order: 0,
		createdAt: now,
		updatedAt: now,
		blendMode: 'source-over',
		mode: 'vector'
	} as WhiteboardLayer;
}

export function createRasterWhiteboardLayer(name = 'Paint', order = 0, now = Date.now()): WhiteboardLayer {
	return {
		id: createLayerId(name), name, kind: 'content', visible: true, locked: false,
		opacity: 1, order, createdAt: now, updatedAt: now,
		blendMode: 'source-over', mode: 'raster', revision: 0,
		// As every later change leaves them, so that moving a slider changes nothing else.
		lockPosition: false, lockPixels: false, lockAlpha: false
	};
}

export function createReferenceWhiteboardLayer(name = 'Reference', now = Date.now()): WhiteboardLayer {
	return {
		id: createLayerId(name),
		name,
		kind: 'reference',
		visible: true,
		locked: true,
		opacity: 0.82,
		order: 0,
		createdAt: now,
		updatedAt: now,
		blendMode: 'source-over',
		mode: 'vector'
	};
}

export function createBackgroundWhiteboardLayer(name = 'Background', now = Date.now()): WhiteboardLayer {
	return {
		id: createLayerId(name),
		name,
		kind: 'background',
		visible: true,
		locked: true,
		opacity: 1,
		order: 0,
		createdAt: now,
		updatedAt: now,
		blendMode: 'source-over',
		mode: 'vector'
	};
}

/** What a paint layer shows is one value: a picture, where it lies and what is in it. */
const PICTURE = ['assetId', 'assetUrl', 'assetOffsetX', 'assetOffsetY', 'pixelWidth', 'pixelHeight', 'holds', 'revision'] as const;

export function withPictureOf<T extends object>(layer: T, from: Partial<WhiteboardLayer>): T {
	return { ...layer, ...Object.fromEntries(PICTURE.map((part) => [part, from[part]])), ...(from.assetId && { mode: 'raster' }) };
}

/** `holds` names each picture with who made it: `<picture>#<maker>`. */
const pictureOf = (name: string): string => name.replace(/#\w*$/, '');
const makerOf = (name: string): string => name.slice(pictureOf(name).length);

/** Who makes the pictures of this page. The strokes that are looked for in them live no longer than it. */
export const MAKER = Math.random().toString(36).slice(2, 10);

/** An older app leaves `holds` out or as it was. Then nothing is known of its picture but the picture itself. */
export const saysWhatItHolds = ({ assetId, holds }: Partial<WhiteboardLayer>): boolean =>
	!!assetId && !!holds?.length && pictureOf(holds[holds.length - 1]) === assetId;

/** The pictures a paint layer goes on from, and its own. */
export function picturesIn(layer: Partial<WhiteboardLayer> = {}): string[] {
	return !layer.assetId ? [] : saysWhatItHolds(layer) ? layer.holds!.map(pictureOf) : [layer.assetId];
}

/** How many earlier pictures one names, whoever made them, and of how many people the last one. */
const NAMED_PICTURES = 40, NAMED_MAKERS = 100;

/**
 * What a new picture holds that goes on from the one of `layer`. The last picture of each person stays
 * named, however many others came since: who was away looks for their own last one, and when it is
 * missing their strokes are painted once more, over everything. The older ones of the same person are in it.
 */
export function holdsAfter(layer: Partial<WhiteboardLayer>, picture: string, maker: string, saved?: string): string[] {
	const before = saysWhatItHolds(layer) ? layer.holds! : picturesIn(layer);
	const names = [...before, `${picture}#${maker}`], makers = new Set<string>();
	return names.reverse().filter((name, back) => {
		const by = makerOf(name), last = !!by && !makers.has(by) && makers.size < NAMED_MAKERS;
		if (last) makers.add(by);
		return last || back < NAMED_PICTURES || pictureOf(name) === saved;
	}).reverse();
}

/** Whether somebody else has painted on a layer since it was like `then`. */
export const othersPainted = (layer: Partial<WhiteboardLayer>, then: Partial<WhiteboardLayer>): boolean => {
	if (!layer.assetId || layer.assetId === then.assetId) return false;
	const before = picturesIn(then);
	return !saysWhatItHolds(layer) || layer.holds!.some((name) => makerOf(name) !== `#${MAKER}` && !before.includes(pictureOf(name)));
};

export function goesOnFrom(layer: Partial<WhiteboardLayer>, earlier: Partial<WhiteboardLayer> | undefined): boolean {
	return !earlier?.assetId || picturesIn(layer).includes(earlier.assetId);
}

/** With a picture that goes on from the saved one: when its own does not, with the saved one. */
export function onSavedPicture(layer: WhiteboardLayer, saved: WhiteboardLayer[]): WhiteboardLayer {
	const there = saved.find(({ id }) => id === layer.id);
	return there && !goesOnFrom(layer, there) ? withPictureOf(layer, there) : layer;
}

export function cloneWhiteboardLayer(layer: WhiteboardLayer): WhiteboardLayer {
	return { ...layer };
}

export function cloneWhiteboardLayers(layers: WhiteboardLayer[]): WhiteboardLayer[] {
	return layers.map(cloneWhiteboardLayer);
}

export function sortWhiteboardLayers(layers: WhiteboardLayer[]): WhiteboardLayer[] {
	return [...layers].sort((a, b) => a.order - b.order || a.createdAt - b.createdAt || a.name.localeCompare(b.name));
}

export function normalizeWhiteboardLayer(
	candidate: Partial<WhiteboardLayer> | null | undefined,
	index: number,
	now = Date.now()
): WhiteboardLayer | null {
	if (!candidate || typeof candidate !== 'object') return null;
	const id = typeof candidate.id === 'string' && candidate.id.trim() ? candidate.id.trim() : createLayerId(`layer-${index + 1}`);
	const name = typeof candidate.name === 'string' && candidate.name.trim() ? candidate.name.trim() : `Layer ${index + 1}`;
	const kind = candidate.kind === 'reference' || candidate.kind === 'background' ? candidate.kind : 'content';
	const visible = candidate.visible !== false;
	const locked = candidate.locked === true;
	const opacity = clampLayerOpacity(Number.isFinite(candidate.opacity as number) ? Number(candidate.opacity) : 1);
	const order = Number.isFinite(candidate.order as number) ? Number(candidate.order) : index;
	const createdAt = Number.isFinite(candidate.createdAt as number) ? Number(candidate.createdAt) : now;
	const updatedAt = Number.isFinite(candidate.updatedAt as number) ? Number(candidate.updatedAt) : now;
	const blendMode =
		candidate.blendMode === undefined ||
		typeof candidate.blendMode !== 'string' ||
		!WHITEBOARD_BLEND_MODES.includes(candidate.blendMode as (typeof WHITEBOARD_BLEND_MODES)[number])
			? 'source-over'
			: candidate.blendMode;
	const mode = candidate.mode === 'raster' ? 'raster' : 'vector';

	return {
		id,
		name,
		kind,
		visible,
		locked,
		lockPosition: candidate.lockPosition === true,
		lockPixels: candidate.lockPixels === true,
		lockAlpha: candidate.lockAlpha === true,
		opacity,
		order,
		createdAt,
		updatedAt,
		blendMode,
		mode,
		assetId: typeof candidate.assetId === 'string' ? candidate.assetId : undefined,
		assetUrl: typeof candidate.assetUrl === 'string' ? candidate.assetUrl : undefined,
		pixelWidth: Number.isFinite(candidate.pixelWidth as number) ? Number(candidate.pixelWidth) : undefined,
		pixelHeight: Number.isFinite(candidate.pixelHeight as number) ? Number(candidate.pixelHeight) : undefined,
		assetOffsetX: Number.isFinite(candidate.assetOffsetX as number) ? Number(candidate.assetOffsetX) : undefined,
		assetOffsetY: Number.isFinite(candidate.assetOffsetY as number) ? Number(candidate.assetOffsetY) : undefined,
		holds: Array.isArray(candidate.holds) ? candidate.holds.filter((one) => typeof one === 'string') : undefined,
		revision: Number.isFinite(candidate.revision as number) ? Number(candidate.revision) : 0
	};
}

export function normalizeWhiteboardLayers(
	candidates: unknown,
	fallback: WhiteboardLayer[] = [createDefaultWhiteboardLayer()]
): WhiteboardLayer[] {
	if (!Array.isArray(candidates) || candidates.length === 0) {
		return cloneWhiteboardLayers(fallback);
	}

	const layers = candidates
		.map((candidate, index) => normalizeWhiteboardLayer(candidate as Partial<WhiteboardLayer>, index))
		.filter((layer): layer is WhiteboardLayer => Boolean(layer));

	if (layers.length === 0) {
		return cloneWhiteboardLayers(fallback);
	}

	return sortWhiteboardLayers(layers);
}

export function getLayerOpacity(layers: WhiteboardLayer[], layerId: string | undefined | null): number {
	const layer = layers.find((candidate) => candidate.id === layerId) || null;
	return layer ? clampLayerOpacity(layer.opacity) : 1;
}

export function resolveWhiteboardLayerId(
	layers: WhiteboardLayer[],
	layerId: string | undefined | null
): string {
	if (layerId && layers.some((layer) => layer.id === layerId)) {
		return layerId;
	}
	return layers[0]?.id || DEFAULT_WHITEBOARD_LAYER_ID;
}

/**
 * The layer somebody draws on. Theirs stays theirs, locked or not. Without it the one the board was left on, if that
 * takes a stroke, or another that does: the lowest layer is often a pasted picture, and that one is locked.
 */
export function layerToDrawOn(layers: WhiteboardLayer[], own: string, leftOn = ''): string {
	const open = layers.filter(layerAllowsNewContent), named = (all: WhiteboardLayer[], id: string) => all.find((layer) => layer.id === id);
	return (named(layers, own) ?? named(open, leftOn) ?? open.find((layer) => layer.mode !== 'raster') ?? open[0] ?? layers[0])?.id ?? DEFAULT_WHITEBOARD_LAYER_ID;
}

/** Where parts of a flow map go: older apps show nothing but the paint of a paint layer. */
export function resolveFlowLayerId(layers: WhiteboardLayer[], activeLayerId: string): string {
	const drawable = layers.filter((layer) => layer.mode !== 'raster' && layer.visible !== false && !layer.locked && !layer.lockPixels);
	return (drawable.find((layer) => layer.id === activeLayerId) ?? drawable[0])?.id ?? resolveWritableWhiteboardLayerId(layers, activeLayerId);
}

export function resolveWritableWhiteboardLayerId(
	layers: WhiteboardLayer[],
	preferredLayerId: string | undefined | null
): string {
	const preferred = preferredLayerId ? layers.find((layer) => layer.id === preferredLayerId) || null : null;
	if (preferred && preferred.visible !== false && preferred.locked !== true) {
		return preferred.id;
	}
	const fallback = layers.find((layer) => layer.visible !== false && layer.locked !== true) || null;
	if (fallback) {
		return fallback.id;
	}
	return resolveWhiteboardLayerId(layers, preferredLayerId);
}
