/**
 * pictureWire.ts: how the pictures of a call look on their way through the server.
 *
 * They ride on the same `wabidb-media` messages as the voice. The server hands the whole message on as it
 * is (media_reactions_signaling.rs), so words can be added here without touching any Rust; an app that does
 * not know one passes over it, and a message without `kind` is voice.
 *
 * IMPORTANT: every picture goes out as a BASE64 STRING inside `payload`. socketioxide's
 * `Data<serde_json::Value>` extractor silently drops binary attachments.
 */

export type WabidbMediaKind = 'audio' | 'video';

export interface WabidbMediaEnvelope {
  sessionId: string;
  userId: string;
  kind: WabidbMediaKind;
  seq: number;
  payload: string; // base64 — ALWAYS a string, never binary
  // Which outbound feed produced this video frame. Absent on audio, and
  // absent on video sent by pre-P1 senders (receiver treats those as camera).
  source?: WabidbVideoSource;
  // video-only chunking / metadata (absent for audio)
  chunkIndex?: number;
  chunkCount?: number;
  keyFrame?: boolean;
  codec?: string;
  width?: number;
  height?: number;
  /** The sender switched this camera or screen off. Carries no picture; apps from before it pass over it. */
  ended?: boolean;
  /** With `ended`: only for now, the line has no room for it. */
  why?: 'line';
  /** With `ended`, or with the first piece of a voice: it goes on in another shape. Only older apps have to begin anew for that. */
  goesOn?: boolean;
  /** With `ended` and no source, which older apps pass over: words to whoever sends pictures.
   * `ask`: send a full one, there is nothing to build on; `of` names one picture (see videoStreamKey), without it all
   * are meant. `room`: so many bytes a second may all your pictures together take on my line; 0 is none for the moment. */
  ask?: 'full';
  of?: string;
  room?: number;
  /** With `room`: the server leaves these out for me, and nobody has to do without for my sake. So it means the others, and
   *  they get only a little smaller. */
  without?: WabidbVideoSource[];
  /** Whoever says this has these on. For somebody who gets no pictures and would not know. */
  shows?: WabidbVideoSource[];
  /** Like `room`, for the voices: the line of whoever says this is weak, so they come thin for a while (thinVoice.ts). */
  voice?: 'thin' | 'full';
  /** With the first piece of a voice: how many ms of it there are in each one, when they are not the usual 40. */
  pieceMs?: number;
  /** Your pictures have come here up to the piece with this `at`. In a call of two only: with more people nobody waits for it. */
  got?: number;
  /** This picture is smaller, or only one now and then, because a line is weak. */
  weak?: 'small' | 'still';
  /** Nothing new: sent once more for somebody who has none yet, and at first less sharp than what the others have. */
  again?: boolean;
  /** The sender's own clock in ms when this piece of a picture or a voice went out: so the other end sees whether they take
   *  longer than before (pieceDelay.ts). */
  at?: number;
}

export type WabidbVideoSource = 'camera' | 'screen';
const sourcesIn = (some: unknown[]) => (['camera', 'screen'] as const).filter(one => some.includes(one));

const VIDEO_CHUNK_RAW_BYTES = 16 * 1024; // 16 KiB raw → ~21 KiB base64
const MOST_CHUNKS = 4096;

/**
 * Parse an incoming `wabidb-media` message into a normalized envelope.
 * Backward compatible: old audio senders emit `{ sessionId, userId, payload }`
 * (no `kind`) — we treat those as audio. Anything with `kind: 'video'` is
 * routed to the video path.
 */
export function parseWabidbMediaEnvelope(raw: any): WabidbMediaEnvelope | null {
  if (!raw || typeof raw !== 'object') return null;
  const sessionId = typeof raw.sessionId === 'string' ? raw.sessionId : '';
  const userId = typeof raw.userId === 'string' ? raw.userId : '';
  if (!sessionId || !userId) return null;

  const kind: WabidbMediaKind = raw.kind === 'video' ? 'video' : 'audio';
  const seq = typeof raw.seq === 'number' ? raw.seq : 0;
  const payload = typeof raw.payload === 'string' ? raw.payload : '';

  return {
    sessionId,
    userId,
    kind,
    seq,
    payload,
    source: raw.source === 'screen' ? 'screen' : raw.source === 'camera' ? 'camera' : undefined,
    chunkIndex: typeof raw.chunkIndex === 'number' ? raw.chunkIndex : undefined,
    chunkCount: typeof raw.chunkCount === 'number' ? raw.chunkCount : undefined,
    keyFrame: raw.keyFrame === true,
    codec: typeof raw.codec === 'string' ? raw.codec : undefined,
    width: typeof raw.width === 'number' ? raw.width : undefined,
    height: typeof raw.height === 'number' ? raw.height : undefined,
    ...(raw.ended === true && { ended: true }),
    ...(raw.why === 'line' && { why: 'line' as const }),
    ...(raw.goesOn === true && { goesOn: true }),
    ...(raw.ask === 'full' && { ask: 'full' as const }),
    ...(typeof raw.of === 'string' && { of: raw.of }),
    ...(typeof raw.room === 'number' && raw.room >= 0 && { room: raw.room }),
    ...(Array.isArray(raw.without) && { without: sourcesIn(raw.without) }),
    ...(Array.isArray(raw.shows) && { shows: sourcesIn(raw.shows) }),
    ...((raw.voice === 'thin' || raw.voice === 'full') && { voice: raw.voice as 'thin' | 'full' }),
    ...(typeof raw.pieceMs === 'number' && raw.pieceMs >= 20 && raw.pieceMs <= 1_000 && { pieceMs: raw.pieceMs }),
    ...((raw.weak === 'small' || raw.weak === 'still') && { weak: raw.weak as 'small' | 'still' }),
    ...(raw.again === true && { again: true }),
    ...(typeof raw.at === 'number' && { at: raw.at }),
    ...(typeof raw.got === 'number' && { got: raw.got })
  };
}

export function buildAudioEnvelope(
  sessionId: string,
  userId: string,
  payloadBase64: string,
  seq: number
): WabidbMediaEnvelope {
  return { sessionId, userId, kind: 'audio', seq, payload: payloadBase64 };
}

/**
 * Split a single encoded frame (raw bytes) into one-or-more base64 chunk
 * envelopes. `seq` is the frame index; chunkIndex/chunkCount let the receiver
 * reassemble. Metadata (codec/width/height/keyFrame) rides on EVERY chunk so
 * reassembly can configure the decoder as soon as the first chunk lands.
 */
export function splitFrameIntoChunks(
  sessionId: string,
  userId: string,
  seq: number,
  frameBytes: Uint8Array,
  meta: Pick<WabidbMediaEnvelope, 'source' | 'weak' | 'again'> & { codec: string; width: number; height: number; keyFrame: boolean },
  pieceBytes = VIDEO_CHUNK_RAW_BYTES
): WabidbMediaEnvelope[] {
  const total = frameBytes.length;
  const chunkCount = Math.max(1, Math.ceil(total / pieceBytes));
  const out: WabidbMediaEnvelope[] = [];
  for (let i = 0; i < chunkCount; i++) {
    const start = i * pieceBytes;
    const end = Math.min(total, start + pieceBytes);
    const slice = frameBytes.subarray(start, end);
    out.push({
      sessionId,
      userId,
      kind: 'video',
      seq,
      payload: bytesToBase64(slice),
      source: meta.source,
      chunkIndex: i,
      chunkCount,
      keyFrame: meta.keyFrame,
      codec: meta.codec,
      width: meta.width,
      height: meta.height,
      ...(meta.weak && { weak: meta.weak }),
      ...(meta.again && { again: true })
    });
  }
  return out;
}

// Local base64 helpers (kept private to avoid clashing with the relay's).
function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

// ============================================================================
// Reassembly buffer (receiver side)
// ============================================================================

/**
 * Collects video chunks keyed by (stableUserId, source, seq) and returns the
 * full frame bytes once every chunk has arrived (order-independent).
 */
export interface ReassembledFrame {
  frame: Uint8Array;
  codec: string;
  width: number;
  height: number;
  keyFrame: boolean;
  source: WabidbVideoSource;
  /** Sender's frame sequence — the receiver's jitter buffer / loss
   * recovery key. Monotonic per (user, source) encoder stream; resets to 0
   * when the sender restarts capture (a new stream). */
  seq: number;
  /** Nothing new for whoever has the ones before it. */
  again?: boolean;
}

/**
 * Stable stream key: `toStableUserKey(userId):source`. Absent source (video
 * from pre-P1 senders) defaults to 'camera' so old senders still render.
 */
export function videoStreamKey(rawUserId: string, source?: WabidbVideoSource): string {
  return `${stableUserPrefix(rawUserId)}:${source ?? 'camera'}`;
}

/** `user-2:screen` -> ['2', 'screen'] (raw form for reassembler.clearStream). */
export function splitStreamKey(key: string): [string, WabidbVideoSource | undefined] {
  const idx = key.lastIndexOf(':');
  const source = key.slice(idx + 1);
  const stable = key.slice(0, idx);
  return [stable.replace(/^user-/, ''), source === 'camera' || source === 'screen' ? source : undefined];
}

export function stableUserPrefix(rawUserId: string): string {
  return /^\d+$/.test(rawUserId) ? `user-${rawUserId}` : rawUserId;
}

export class WabidbVideoReassembler {
  // `${stableUserId}:${source}` -> seq -> ChunkSet
  private byStream = new Map<string, Map<number, ChunkSet>>();

  push(env: WabidbMediaEnvelope): ReassembledFrame | null {
    if (env.kind !== 'video' || !env.payload) return null;
    const chunkCount = env.chunkCount ?? 1;
    const chunkIndex = env.chunkIndex ?? 0;
    // The numbers come from somebody else's app: one that makes no sense must not fill the memory.
    if (!(chunkCount >= 1 && chunkCount <= MOST_CHUNKS && chunkIndex >= 0 && chunkIndex < chunkCount)) return null;
    const bytes = base64ToBytes(env.payload);
    const key = videoStreamKey(env.userId, env.source);

    let userMap = this.byStream.get(key);
    if (!userMap) {
      userMap = new Map();
      this.byStream.set(key, userMap);
    }
    // A frame whose chunks never all arrive (a loss) leaves its partial
    // ChunkSet here. Bound the map so persistent loss can't leak memory:
    // drop the oldest in-flight seq (its frame is already unrecoverable —
    // the jitter buffer is waiting on the next keyframe).
    if (userMap.size > 64) {
      const oldest = userMap.keys().next().value;
      if (oldest !== undefined) userMap.delete(oldest);
    }
    let set = userMap.get(env.seq);
    if (!set || set.chunkCount !== chunkCount) { // another count: left over from a row of numbers before this one
      set = {
        seq: env.seq,
        chunkCount,
        chunks: new Array(chunkCount).fill(null),
        codec: env.codec ?? '',
        width: env.width ?? 0,
        height: env.height ?? 0,
        keyFrame: env.keyFrame === true,
        again: env.again === true
      };
      userMap.set(env.seq, set);
    }
    if (set.chunks[chunkIndex] === null) {
      set.chunks[chunkIndex] = bytes;
    }
    if (set.chunks.every((c) => c !== null)) {
      const totalLen = set.chunks.reduce((n, c) => n + (c ? c.length : 0), 0);
      const frame = new Uint8Array(totalLen);
      let offset = 0;
      for (const c of set.chunks) {
        if (!c) continue;
        frame.set(c, offset);
        offset += c.length;
      }
      userMap.delete(env.seq);
      const { codec, width, height, keyFrame, again } = set;
      return { frame, codec, width, height, keyFrame, source: env.source ?? 'camera', seq: env.seq, ...(again && { again }) };
    }
    return null;
  }

  clearStream(rawUserId: string, source?: WabidbVideoSource): void {
    this.byStream.delete(videoStreamKey(rawUserId, source));
  }

  /** Legacy name kept for compatibility — clears every source for the user. */
  clearUser(rawUserId: string): void {
    for (const key of Array.from(this.byStream.keys())) {
      if (key.startsWith(`${stableUserPrefix(rawUserId)}:`)) this.byStream.delete(key);
    }
  }
}

interface ChunkSet {
  seq: number;
  chunkCount: number;
  chunks: (Uint8Array | null)[];
  codec: string;
  width: number;
  height: number;
  keyFrame: boolean;
  again: boolean;
}

// ============================================================================
// Feature detection
// ============================================================================

export function hasWebCodecs(): boolean {
  return (
    typeof globalThis !== 'undefined' &&
    !!(globalThis as any).VideoEncoder &&
    !!(globalThis as any).VideoDecoder &&
    !!(globalThis as any).VideoFrame
  );
}
