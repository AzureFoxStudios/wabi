/**
 * callRecordingVideo.ts
 * Video composition and rendering for call recording
 */

import {
	buildParticipants,
	buildRenderTiles,
	buildWabidbAwareParticipants,
	getInitial,
	mergeScreenShareEntries,
	type ParticipantMedia,
	type RenderTile,
	type ShareMedia
} from './callRenderModel';
import { pictureIn, type CallTile, type TileArrangement } from './callTiles';
import { arrangeCall, loadMemory, type TileMemory } from './callTileOrder';
import type { CallRecordingPresetConfig, CallRecordingSnapshot, PictureNote, TileRect } from './callRecordingTypes';
import { colorFromLabel } from './callRecordingUtils';
import { putStream } from './mediaStreamBinding';

/** Everybody in the call with their camera, and every shared screen, whichever way they come in. */
export function whoIsInThePicture(snapshot: CallRecordingSnapshot): { participants: ParticipantMedia[]; shares: ShareMedia[] } {
	const everybody = buildParticipants(snapshot.activeCalls, snapshot.isInCall, snapshot.localStream, snapshot.isVideoOff, snapshot.people);
	const camera = snapshot.localVideo.get('camera') ?? null, screen = snapshot.localVideo.get('screen') ?? (snapshot.isSharing ? snapshot.localScreenStream : null);
	const names = Object.fromEntries(everybody.filter((one) => !one.isLocal).map((one) => [one.id, one.label]));
	const named = (label: string, screenOf = false) => (snapshot.myName ? `${snapshot.myName}${screenOf ? "'s Screen" : ''}` : label);
	const direct = new Map(everybody.map((one) => [one.id, one.stream]));
	return {
		participants: buildWabidbAwareParticipants(everybody, snapshot.remoteVideo, camera, screen, {})
			// The way to their computer broke and the server has no picture of them either: the last one would only look as if they sat very still.
			.map((one) => (one.isLocal ? { ...one, label: named(one.label) } : one.isDown && one.stream === direct.get(one.id) ? { ...one, hasVideo: false } : one)),
		shares: mergeScreenShareEntries(snapshot.remoteVideo, snapshot.screenShares, screen, names)
			.map((share) => ({ id: share.key, participantId: share.ownerId, label: share.isLocal ? named(share.label, true) : share.label, isLocal: share.isLocal, stream: share.stream }))
	};
}

/** What stands at a picture that came over the server. It keeps its place, as on the call's own page. */
export function noteAt(tile: RenderTile, snapshot: Pick<CallRecordingSnapshot, 'remoteVideo' | 'pictureNotes'>): PictureNote | undefined {
	if (!tile.stream) return undefined;
	for (const [key, note] of snapshot.pictureNotes) if (snapshot.remoteVideo.get(key) === tile.stream) return note;
	return undefined;
}

/** The clock of the picture. A page in the background gets its own timers about once a second; a worker's go on. */
function everyFrame(ms: number, draw: () => void): () => void {
	let worker: Worker | null = null, timer: ReturnType<typeof setInterval> | null = null;
	const alone = () => { worker?.terminate(); worker = null; timer ??= setInterval(draw, ms); };
	try {
		worker = new Worker(new URL('./callRecordingClock.worker.ts', import.meta.url), { type: 'module' });
		worker.onmessage = draw;
		worker.onerror = alone;
		worker.postMessage(ms);
	} catch {
		alone();
	}
	return () => { worker?.terminate(); if (timer) clearInterval(timer); };
}

export class RecordingVideoComposer {
	private readonly canvas: HTMLCanvasElement;
	private readonly context: CanvasRenderingContext2D;
	private readonly stream: MediaStream;
	private readonly videoElements = new Map<string, HTMLVideoElement>();
	private readonly width: number;
	private readonly height: number;
	private readonly frameRate: number;
	private stopClock: (() => void) | null = null;
	private orderedTiles: RenderTile[] = [];
	private notes = new Map<string, PictureNote>();
	private memory: TileMemory = loadMemory('');
	private lastArrangement: TileArrangement | null = null;
	private sessionId = '';

	constructor(preset: CallRecordingPresetConfig) {
		this.width = preset.width;
		this.height = preset.height;
		this.frameRate = preset.frameRate;
		this.canvas = document.createElement('canvas');
		this.canvas.width = this.width;
		this.canvas.height = this.height;
		const context = this.canvas.getContext('2d', { alpha: false });
		if (!context) {
			throw new Error('No canvas for the recording.');
		}
		this.context = context;
		this.stream = this.canvas.captureStream(this.frameRate);
	}

	start(): void {
		if (this.stopClock) return;
		this.stopClock = everyFrame(Math.max(24, Math.round(1000 / this.frameRate)), () => this.drawFrame());
		this.drawFrame();
	}

	sync(snapshot: CallRecordingSnapshot): void {
		const { participants, shares } = whoIsInThePicture(snapshot);
		this.orderedTiles = buildRenderTiles(participants, shares);
		this.sessionId = snapshot.sessionIds[0] ?? '';
		this.memory = snapshot.picks ? { ...loadMemory(this.sessionId), picked: snapshot.picks } : loadMemory(this.sessionId);
		this.notes = new Map(this.orderedTiles.flatMap((tile) => { const note = noteAt(tile, snapshot); return note ? [[tile.id, note] as const] : []; }));
		this.syncVideoElements();
	}

	getStream(): MediaStream {
		return this.stream;
	}

	private syncVideoElements(): void {
		const desired = new Map<string, MediaStream>();
		for (const tile of this.orderedTiles) {
			if (tile.kind === 'avatar' || !tile.stream) continue;
			if (!tile.stream.getVideoTracks().length) continue;
			desired.set(tile.id, tile.stream);
		}

		for (const [tileId, video] of this.videoElements.entries()) {
			if (desired.has(tileId)) continue;
			video.pause();
			video.srcObject = null;
			this.videoElements.delete(tileId);
		}

		for (const [tileId, stream] of desired.entries()) {
			const existing = this.videoElements.get(tileId);
			if (existing) {
				const before = existing.srcObject;
				putStream(existing, stream);
				if (existing.srcObject !== before) void existing.play().catch(() => undefined);
				continue;
			}
			const video = document.createElement('video');
			video.autoplay = true;
			video.muted = true;
			video.playsInline = true;
			putStream(video, stream);
			void video.play().catch(() => undefined);
			this.videoElements.set(tileId, video);
		}
	}

	private computeRects(): TileRect[] {
		const byId = new Map(this.orderedTiles.map((tile) => [tile.id, tile]));
		const tiles: CallTile[] = this.orderedTiles.map((tile) => {
			const video = this.videoElements.get(tile.id);
			const aspect = video && video.videoWidth > 0 && video.videoHeight > 0 ? video.videoWidth / video.videoHeight : undefined;
			return {
				id: tile.id,
				kind: tile.kind === 'screen' ? 'screen' : tile.kind === 'video' ? 'camera' : 'person',
				aspect,
				whole: tile.kind === 'screen' || this.memory.whole.includes(tile.id)
			};
		});
		const { arrangement } = arrangeCall(tiles, this.memory, { width: this.width, height: this.height, gap: 12 }, this.lastArrangement);
		this.lastArrangement = arrangement;
		const rects: TileRect[] = [];
		for (const place of arrangement.tiles) {
			const tile = byId.get(place.id);
			if (tile) rects.push({ tile, x: place.x, y: place.y, width: place.width, height: place.height });
		}
		if (arrangement.more) {
			const first = byId.get(arrangement.more.ids[0]);
			if (first) rects.push({ tile: { ...first, label: `+${arrangement.more.ids.length}` }, ...arrangement.more.rect });
		}
		return rects;
	}

	private drawFrame(): void {
		const ctx = this.context;
		ctx.fillStyle = '#0b1018';
		ctx.fillRect(0, 0, this.width, this.height);

		if (this.orderedTiles.length === 0) {
			this.drawEmptyState();
			return;
		}

		for (const rect of this.computeRects()) {
			this.drawTile(rect);
		}
	}

	private drawEmptyState(): void {
		const ctx = this.context;
		ctx.fillStyle = '#121a27';
		ctx.fillRect(0, 0, this.width, this.height);
		ctx.fillStyle = '#f8fafc';
		ctx.font = '600 42px sans-serif';
		ctx.textAlign = 'center';
		ctx.textBaseline = 'middle';
		ctx.fillText('Call recording', this.width / 2, this.height / 2 - 18);
		ctx.font = '400 24px sans-serif';
		ctx.fillStyle = '#94a3b8';
		ctx.fillText('Waiting for active media', this.width / 2, this.height / 2 + 28);
	}

	private drawTile(rect: TileRect): void {
		const { tile, x, y, width, height } = rect;
		const ctx = this.context;
		const radius = 18;
		ctx.save();
		this.roundRectPath(ctx, x, y, width, height, radius);
		ctx.clip();
		ctx.fillStyle = '#111827';
		ctx.fillRect(x, y, width, height);

		const video = this.videoElements.get(tile.id), note = this.notes.get(tile.id);
		if (!note?.blank && video && video.readyState >= 2) {
			const whole = tile.kind === 'screen' || this.memory.whole.includes(tile.id);
			this.drawVideo(video, x, y, width, height, whole ? 'contain' : 'cover', {
				id: tile.id,
				kind: tile.kind === 'screen' ? 'screen' : 'camera',
				aspect: video.videoWidth && video.videoHeight ? video.videoWidth / video.videoHeight : undefined,
				whole
			});
		} else {
			this.drawAvatarCard(tile, x, y, width, height);
		}

		this.drawTileLabel(note ? [tile.label, note.words] : [tile.label], x, y, width, height);
		ctx.restore();
	}

	private drawVideo(
		video: HTMLVideoElement,
		x: number,
		y: number,
		width: number,
		height: number,
		fit: 'cover' | 'contain',
		tile?: CallTile
	): void {
		const ctx = this.context;
		const sourceWidth = video.videoWidth || width;
		const sourceHeight = video.videoHeight || height;
		const sourceRatio = sourceWidth / sourceHeight;
		if (tile && fit === 'cover') {
			const seen = pictureIn(tile, { width, height });
			const destRatio = seen.width / seen.height;
			let drawWidth = seen.width, drawHeight = seen.height, drawX = x + seen.x, drawY = y + seen.y;
			if (sourceRatio > destRatio) {
				drawWidth = seen.height * sourceRatio;
				drawX = x + seen.x - (drawWidth - seen.width) / 2;
			} else {
				drawHeight = seen.width / sourceRatio;
				drawY = y + seen.y - (drawHeight - seen.height) / 2;
			}
			ctx.save();
			ctx.beginPath();
			ctx.rect(x + seen.x, y + seen.y, seen.width, seen.height);
			ctx.clip();
			ctx.drawImage(video, drawX, drawY, drawWidth, drawHeight);
			ctx.restore();
			return;
		}
		const destRatio = width / height;
		let drawWidth = width;
		let drawHeight = height;
		let drawX = x;
		let drawY = y;

		if ((fit === 'cover' && sourceRatio > destRatio) || (fit === 'contain' && sourceRatio < destRatio)) {
			drawWidth = height * sourceRatio;
			drawX = x - (drawWidth - width) / 2;
		} else {
			drawHeight = width / sourceRatio;
			drawY = y - (drawHeight - height) / 2;
		}

		ctx.drawImage(video, drawX, drawY, drawWidth, drawHeight);
	}

	private drawAvatarCard(tile: RenderTile, x: number, y: number, width: number, height: number): void {
		const ctx = this.context;
		const baseColor = colorFromLabel(tile.label);
		ctx.fillStyle = baseColor;
		ctx.fillRect(x, y, width, height);
		ctx.fillStyle = 'rgba(15, 23, 42, 0.18)';
		ctx.fillRect(x, y, width, height);

		const circleSize = Math.min(width, height) * 0.34;
		const circleX = x + width / 2;
		const circleY = y + height / 2 - 16;
		ctx.fillStyle = 'rgba(255, 255, 255, 0.18)';
		ctx.beginPath();
		ctx.arc(circleX, circleY, circleSize / 2, 0, Math.PI * 2);
		ctx.fill();

		ctx.fillStyle = '#ffffff';
		ctx.textAlign = 'center';
		ctx.textBaseline = 'middle';
		ctx.font = `700 ${Math.max(26, Math.floor(circleSize * 0.44))}px sans-serif`;
		ctx.fillText(getInitial(tile.label), circleX, circleY + 2);
	}

	private drawTileLabel(lines: string[], x: number, y: number, width: number, height: number): void {
		const ctx = this.context;
		const line = 22, labelHeight = 12 + line * lines.length;
		ctx.fillStyle = 'rgba(2, 6, 23, 0.66)';
		ctx.fillRect(x, y + height - labelHeight, width, labelHeight);
		ctx.fillStyle = '#f8fafc';
		ctx.font = '600 16px sans-serif';
		ctx.textAlign = 'left';
		ctx.textBaseline = 'middle';
		// The words get a line of their own, and small letters rather than an end nobody sees.
		lines.forEach((words, n) => ctx.fillText(words, x + 14, y + height - labelHeight + 6 + line * (n + 0.5), width - 28));
	}

	private roundRectPath(
		ctx: CanvasRenderingContext2D,
		x: number,
		y: number,
		width: number,
		height: number,
		radius: number
	): void {
		const r = Math.min(radius, width / 2, height / 2);
		ctx.beginPath();
		ctx.moveTo(x + r, y);
		ctx.arcTo(x + width, y, x + width, y + height, r);
		ctx.arcTo(x + width, y + height, x, y + height, r);
		ctx.arcTo(x, y + height, x, y, r);
		ctx.arcTo(x, y, x + width, y, r);
		ctx.closePath();
	}

	dispose(): void {
		this.stopClock?.();
		this.stopClock = null;
		for (const video of this.videoElements.values()) {
			video.pause();
			video.srcObject = null;
		}
		this.videoElements.clear();
		for (const track of this.stream.getTracks()) {
			track.stop();
		}
	}
}

/** The same arrangement as the call itself, with the picks of whoever records. */
export function placeTiles(tiles: RenderTile[], width: number, height: number, picked: readonly string[] = []): TileRect[] {
	const arithmetic: CallTile[] = tiles.map((tile) => ({
		id: tile.id,
		kind: tile.kind === 'screen' ? 'screen' : tile.kind === 'video' ? 'camera' : 'person'
	}));
	const { arrangement } = arrangeCall(arithmetic, { picked: [...picked], order: [], whole: [], filled: null, gone: {} }, { width, height, gap: 12 });
	const byId = new Map(tiles.map((tile) => [tile.id, tile]));
	return arrangement.tiles.flatMap((place) => {
		const tile = byId.get(place.id);
		return tile ? [{ tile, x: place.x, y: place.y, width: place.width, height: place.height }] : [];
	});
}
