/**
 * wabidbVideoLane.ts: the pictures of a call that goes through the server, one lane for each call.
 *
 *  - pictureWire.ts: how they look on their way.
 *  - pictureSender.ts takes the pictures of a camera or screen and encodes them, in pieces.
 *  - callLine.ts knows how much may be under way to the server, pictureBrake.ts how big a picture may be.
 *    The voice never waits for a picture: a picture gets smaller, then it is one now and then, then none.
 *  - pictureReceiver.ts puts the pictures of one camera or screen of somebody else in order and paints them,
 *    pictureViewer.ts notices when they are more than this person's own line can take, and pictureWish.ts asks the
 *    server to leave some out.
 *  - thinVoice.ts notices when not even the voices have room as they are. The lane also stands in a call without
 *    pictures: it is the one that knows the line and hears what the others say about theirs.
 */

import { writable } from 'svelte/store';
import { lineOf, type CallLine } from './callLine';
import { ensureVideoCodecGlDisplay } from './mediaCapabilities';
import { Allowance, PIECE_WORDS, roomFor, roomUsed, shareOf, shareOfEach, stepFor, STEPS, weaknessOf, type PictureWeakness } from './pictureBrake';
import { PictureReceiver } from './pictureReceiver';
import { PictureSender, type PictureSenderHost } from './pictureSender';
import { Delay, PictureViewer, PLENTY, type PictureOffer } from './pictureViewer';
import {
  hasWebCodecs, parseWabidbMediaEnvelope, splitStreamKey, stableUserPrefix, videoStreamKey, WabidbVideoReassembler,
  type WabidbMediaEnvelope, type WabidbVideoSource
} from './pictureWire';
import { PictureWish, type LeftOut } from './pictureWish';
import type { VoiceShape } from './relayAudioCapture';
import { voiceRoom, type VoiceRoom } from './thinVoice';

export * from './pictureWire';

// ============================================================================
// Public store handles (exposed for UI tiles — not wired into components here)
// ============================================================================

/**
 * Remote video MediaStreams keyed by `videoStreamKey` (`stableUserId:source`,
 * e.g. "user-2:camera" / "user-3:screen"). Consumers must key through
 * videoStreamKey()/toStableUserKey() — never raw envelope ids.
 */
export const wabidbRemoteVideoStreams = writable<Map<string, MediaStream>>(new Map());
/** Session-aware views. The flattened store above remains for legacy surfaces;
 * ownership below ensures removing one call never clears another's same-user
 * feed. Decoders themselves are never shared between sessions. */
export const wabidbRemoteVideoSessions = writable<Map<string, Map<string, MediaStream>>>(new Map());
const remoteOwners = new Map<object, { sessionId: string; streams: Map<string, MediaStream> }>();
const legacyRemoteOwner = {};

/** Whether the LOCAL user currently has any active wabidb outbound video. */
export const wabidbLocalVideoActive = writable<boolean>(false);

/**
 * Local preview streams keyed by source while the corresponding outbound feed
 * is live ('camera' and/or 'screen').
 */
export const wabidbLocalPreviewStreams = writable<Map<WabidbVideoSource, MediaStream>>(new Map());
export const wabidbLocalPreviewSessions = writable<Map<string, Map<WabidbVideoSource, MediaStream>>>(new Map());
const localOwners = new Map<WabidbVideoLane, Map<WabidbVideoSource, MediaStream>>();

export function setWabidbRemoteVideoStream(streamKey: string, stream: MediaStream | null,
  owner: object = legacyRemoteOwner, sessionId = ''): void {
  const entry = remoteOwners.get(owner) ?? { sessionId, streams: new Map<string, MediaStream>() };
  if (stream) entry.streams.set(streamKey, stream); else entry.streams.delete(streamKey);
  if (entry.streams.size) remoteOwners.set(owner, entry); else remoteOwners.delete(owner);
  const all = new Map<string, MediaStream>();
  const sessions = new Map<string, Map<string, MediaStream>>();
  for (const entry of remoteOwners.values()) {
    const session = sessions.get(entry.sessionId) ?? new Map<string, MediaStream>();
    for (const [key, value] of entry.streams) { all.set(key, value); session.set(key, value); }
    sessions.set(entry.sessionId, session);
  }
  wabidbRemoteVideoSessions.set(sessions);
  wabidbRemoteVideoStreams.set(all);
}

function setLocalPreview(owner: WabidbVideoLane, source: WabidbVideoSource, stream: MediaStream | null): void {
  const entry = localOwners.get(owner) ?? new Map<WabidbVideoSource, MediaStream>();
  if (stream) entry.set(source, stream); else entry.delete(source);
  if (entry.size) localOwners.set(owner, entry); else localOwners.delete(owner);
  const all = new Map<WabidbVideoSource, MediaStream>();
  const sessions = new Map<string, Map<WabidbVideoSource, MediaStream>>();
  for (const [lane, entry] of localOwners) {
    sessions.set(lane.viewSessionId, new Map(entry));
    for (const [key, value] of entry) all.set(key, value);
  }
  wabidbLocalPreviewSessions.set(sessions);
  wabidbLocalPreviewStreams.set(all);
  wabidbLocalVideoActive.set(all.size > 0);
}

/** Why a picture is not what it should be: small, one now and then or none because a line is weak, or nothing
 *  comes although the camera is on. Session id → videoStreamKey, `own:camera` and `own:screen` for one's own.
 *  `own:voice` is 'gone' while nothing that this person says gets out. `own:view`: this person's own line is why there is
 *  no picture ('off'), or only the screens ('small'). */
export type PictureTrouble = PictureWeakness | 'gone';
export const wabidbPictureTrouble = writable<Map<string, Map<string, PictureTrouble>>>(new Map());
const troubles = new Map<WabidbVideoLane, Map<string, PictureTrouble>>();

function tellTrouble(lane: WabidbVideoLane, key: string, trouble: PictureTrouble | null): void {
  const mine = troubles.get(lane) ?? new Map<string, PictureTrouble>();
  if ((mine.get(key) ?? null) === trouble) return;
  if (trouble) mine.set(key, trouble); else mine.delete(key);
  if (mine.size) troubles.set(lane, mine); else troubles.delete(lane);
  const all = new Map<string, Map<string, PictureTrouble>>();
  for (const [{ viewSessionId }, one] of troubles) all.set(viewSessionId, new Map([...(all.get(viewSessionId) ?? []), ...one]));
  wabidbPictureTrouble.set(all);
}

// ============================================================================
// Video lane
// ============================================================================

export interface WabidbVideoLaneConfig {
  sessionId: string;
  /** CallSessionManager id; wire session ids remain unchanged. */
  viewSessionId?: string;
  userId: string;
  socket: any; // Socket.IO client
  onError?: (err: Error) => void;
  /** Synchronous room/lifetime gate, checked for EVERY outbound frame. */
  canSend?: () => boolean;
  /** There is no room on the line for this camera or screen for now, or there is again. */
  onPaused?: (source: WabidbVideoSource, paused: boolean) => void;
  /** Nor for the sound of the own screen, which is as much as a voice. */
  onScreenSound?: (paused: boolean) => void;
  /** How the own voice goes out from now on. */
  onVoice?: (shape: VoiceShape) => void;
  /** Nothing of it gets out just now, or it does again. */
  onVoiceStuck?: (stuck: boolean) => void;
  /** The one of this device, but for tests. */
  voices?: VoiceRoom;
  /** More than two people see these pictures: one of them with a weak line may make them small, but not take them away. */
  shared?: boolean;
  /** How long a picture waits at this end before it is shown, in ms. 0: not at all. */
  jitterBufferTargetMs?: number;
  /** After so many ms without a full picture the ones that wait for it are thrown away. */
  gapRecoveryTimeoutMs?: number;
}

type PicturePlan = NonNullable<ReturnType<typeof stepFor>>;

/** 150 ms are 2 to 4 pictures: nobody notices them, and pictures that come in bursts do not stutter. */
const SHOWN_AFTER_MS = 150;
const GAP_RECOVERY_MS = 1500;
const PLAY_EVERY_MS = 50;

const LOOK_EVERY_MS = 500;
/** While a line is getting full, every moment puts more on it. */
const LOOK_AT_OTHERS_EVERY_MS = 190;
/** Bytes a second that pictures begin with. If the line carries more, they have all they want a few seconds later. */
const FIRST_ROOM = 40_000;
const LEAST_ROOM = 1_500;
/** Whatever the encoder makes of it: more than this a second never goes out for one camera or screen. */
const CEILING: Record<WabidbVideoSource, number> = { camera: 110_000, screen: 162_500 };
/** So many of the pictures that were due had to wait: the line carries less. */
const TOO_MANY_HELD = 0.4;
const STRAINED_MS = 150;
/** What somebody said about their line holds this long; they say it again every two seconds. */
const SAID_LASTS_MS = 8_000;
const SAY_EVERY_MS = 2_000;
const NEWCOMER_MS = 4_000;
/** A camera always sends something, at least once a second. */
const GONE_MS = 4_000;
/** Pictures stand still until a line is free again. When that takes longer than so, it is no picture any more. */
const STILL_FOR_MS = 5_000;
/** What waited longer than this for somebody's line is old: a new picture goes out instead. */
const OLD_MS = 1_000;
/** Bytes of words around a piece of a voice. */
const VOICE_WORDS = 200;
/** With pictures on the line there is something else than the voices to give way. */
const PICTURES_JUST_NOW_MS = 1_000;
/** A microphone that is on always sends something. */
const VOICE_COMES_MS = 5_000;
/** Every picture is small for a moment when it begins. Only when that lasts it is worth a word. */
const SMALL_FOR_MS = 3_000;
/** The least that everybody else still gets when one person's line is weak: the text on a screen stays readable. */
const FLOOR: Record<WabidbVideoSource, number> = { camera: roomFor(STEPS.camera[3]), screen: roomFor(STEPS.screen[2]) };
/** And when the server can leave pictures out for that person alone: hardly less than on a good line. */
const FLOOR_WITH_HELP: Record<WabidbVideoSource, number> = { camera: roomFor(STEPS.camera[1]), screen: roomFor(STEPS.screen[1]) };
const least = (sources: readonly WabidbVideoSource[], floor: Record<WabidbVideoSource, number>) => sources.reduce((sum, source) => sum + floor[source], 0);
const EVERYTHING: readonly LeftOut[] = ['camera', 'screen', 'screen-sound'];
/** How often somebody who asks for thin voices is told what they do not see. */
const SHOW_EVERY_MS = 10_000;

/** Everything, or without the cameras while there is a screen to look at. `sends`: what each person has on. */
function offersFor(sends: readonly WabidbVideoSource[][]): PictureOffer[] {
  const all = sends.flat(), screens = all.filter(source => source === 'screen');
  return [{ need: least(all, FLOOR_WITH_HELP), without: [] },
    ...(screens.length && screens.length < all.length ? [{ need: least(screens, FLOOR_WITH_HELP), without: ['camera' as const] }] : [])];
}

/** Counters for CallModal's Diag overlay and the native smoke checks. Formatting lives in callingWabidb. */
export interface WabidbVideoSourceDiagnostics {
  framesEncoded: number;
  envelopesSent: number;
  encodeErrors: number;
}

export interface WabidbVideoLaneDiagnostics {
  senders: Partial<Record<WabidbVideoSource, WabidbVideoSourceDiagnostics>>;
  receiver: { envelopesReceived: number; framesDecoded: number };
}

export class WabidbVideoLane {
  readonly viewSessionId: string;
  readonly sessionId: string;
  readonly userId: string;
  readonly socket: any;
  readonly diag: WabidbVideoLaneDiagnostics = { senders: {}, receiver: { envelopesReceived: 0, framesDecoded: 0 } };
  private closed = false;

  // Camera and screen run beside each other, each with an encoder of its own.
  private readonly senders = new Map<WabidbVideoSource, PictureSender>();
  private readonly pendingSenders = new Map<WabidbVideoSource, Promise<void>>();
  private readonly line: CallLine;
  private stopListening: (() => void) | null = null;
  private lookedAt = -Infinity;
  private lookedAtOthers = -Infinity;
  /** Bytes a second for all own pictures together, as far as this line carries them. */
  private readonly room = new Allowance(FIRST_ROOM, LEAST_ROOM, FIRST_ROOM, 1.25);
  /** How fast they go out. Nobody knows yet what the line of a new viewer takes, so it begins slowly for each. */
  private pace = FIRST_ROOM;
  private purse = 0;
  private purseAt = 0;
  private turn = 0;
  private count = { due: 0, held: 0, since: 0 };
  private heldUp = false;
  private readonly smallSince = new Map<WabidbVideoSource, number>();
  /** What the others said their lines take, by connection, and the least of it; null: nobody said anything. */
  private readonly said = new Map<string, { room: number; until: number; without?: readonly WabidbVideoSource[] }>();
  private readonly known = new Set<string>();
  private limit: number | null = null;
  private stoppedAt = 0;

  private readonly reassembler = new WabidbVideoReassembler();
  private readonly receivers = new Map<string, PictureReceiver>();
  private readonly viewer: PictureViewer;
  private readonly cameAt = new Map<string, number>();
  private askedAt = -Infinity;
  private told = { room: null as number | null, at: -Infinity, without: '' };
  private wish: PictureWish | null = null;
  /** What this person did without at the last look. */
  private out: readonly LeftOut[] = [];
  /** The pictures come from an app that does not hear how much room there is. */
  private deaf = false;
  /** When somebody without pictures was last told which ones there are. */
  private showedAt = -Infinity;
  private playTimer: ReturnType<typeof setInterval> | null = null;

  private readonly voices: VoiceRoom;
  private readonly delays = { voices: new Map<string, Delay>(), pictures: new Map<string, Delay>() };
  /** Whose lines have room for thin voices only, by connection, and how long that holds. */
  private readonly thinFor = new Map<string, number>();
  private pictureAt = -Infinity;
  private askedThin: number | null = null;
  private shape: VoiceShape = 'full';
  private stuck = false;
  private screenQuiet = false;

  constructor(private readonly cfg: WabidbVideoLaneConfig) {
    this.sessionId = cfg.sessionId;
    this.viewSessionId = cfg.viewSessionId ?? cfg.sessionId;
    this.userId = cfg.userId;
    this.socket = cfg.socket;
    this.line = lineOf(cfg.socket);
    this.viewer = new PictureViewer(!cfg.shared);
    this.voices = cfg.voices ?? voiceRoom;
  }

  canSend(): boolean { return !this.closed && (this.cfg.canSend?.() ?? true); }

  get isActive(): boolean { return this.senders.size > 0; }

  get activeSources(): WabidbVideoSource[] { return [...this.senders.keys()]; }

  /** The room is open: the line is measured from now on, and whoever has a picture sends it whole. */
  begin(): void {
    if (this.closed || this.stopListening) return;
    this.wish = new PictureWish(this.socket, this.sessionId, () => this.askFull());
    this.wishFor(false);
    this.stopListening = this.line.listen(() => this.goOn());
    this.askFull();
  }

  /** Somebody came. An older app, or one that only listens, cannot ask for a full picture: they get one when they had time to connect. */
  somebodyCame(): void {
    setTimeout(() => { for (const sender of this.senders.values()) sender.askedForFull(NEWCOMER_MS - 500); }, NEWCOMER_MS);
  }

  private say(words: Partial<WabidbMediaEnvelope>): void {
    if (this.canSend()) this.socket.emit('wabidb-media', {
      sessionId: this.sessionId, userId: this.userId, kind: 'video', seq: 0, payload: '', ended: true, ...words
    });
  }

  private readonly fail = (error: unknown): void => { this.cfg.onError?.(error instanceof Error ? error : new Error(String(error))); };

  // --------------------------------------------------------------------------
  // Sending
  // --------------------------------------------------------------------------

  async startLocalVideo(source: WabidbVideoSource, stream: MediaStream): Promise<void> {
    const refuse = (error: Error) => {
      stream.getTracks().forEach(track => track.stop());
      return error;
    };
    if (this.closed) throw refuse(new DOMException('Video lane closed', 'AbortError'));
    if (!hasWebCodecs() || !ensureVideoCodecGlDisplay()) {
      const error = refuse(new Error(hasWebCodecs()
        ? 'Video is unavailable: this webview has no graphics context for video codecs'
        : 'WebCodecs not available in this browser — video lane disabled'));
      this.fail(error);
      throw error;
    }
    if (this.senders.get(source)?.owns(stream)) {
      await this.pendingSenders.get(source);
      return;
    }
    // Replacement retires the old sender before any await, including a sender
    // still selecting a codec. An old finally may not remove its replacement.
    const replaces = this.senders.has(source);
    this.stopLocalVideoSource(source, false);
    const first = stepFor(source, shareOf(source, this.room.value, [...this.senders.keys(), source]));
    const sender = new PictureSender(source, this.host, first);
    this.senders.set(source, sender);
    this.heed(performance.now()); // somebody may have said before what their line takes
    const pending = sender.start(stream);
    this.pendingSenders.set(source, pending);
    try {
      await pending;
      if (this.closed || this.senders.get(source) !== sender) throw new DOMException('Video sender superseded', 'AbortError');
      setLocalPreview(this, source, stream);
      this.showedAt = -Infinity;
      if (!sender.step) { // no room for it from the beginning
        sender.askedForFull();
        this.cfg.onPaused?.(source, true);
      }
    } catch (error) {
      sender.stop();
      if (this.senders.get(source) === sender) this.senders.delete(source);
      if (replaces && !this.senders.has(source)) this.say({ source }); // nothing follows the earlier picture
      this.fail(error);
      throw error;
    } finally {
      if (this.pendingSenders.get(source) === pending) this.pendingSenders.delete(source);
    }
  }

  private readonly host: PictureSenderHost = (lane => ({
    get sessionId() { return lane.sessionId; },
    get userId() { return lane.userId; },
    canSend: () => lane.canSend(),
    // Small enough that a word behind it does not wait long, on this line and on that of the weakest viewer.
    pieceSize: () => Math.max(1_000, Math.min(lane.line.piece, Math.floor((lane.limit || Infinity) / 10))),
    lineIsFull: () => lane.line.tight,
    goOn: () => lane.goOn(),
    say: words => lane.say(words),
    fail: error => lane.fail(error),
    count: (source, what) => { lane.countersOf(source)[what]++; }
  }))(this);

  private countersOf(source: WabidbVideoSource): WabidbVideoSourceDiagnostics {
    return this.diag.senders[source] ??= { framesEncoded: 0, envelopesSent: 0, encodeErrors: 0 };
  }

  /** Stop exactly one outbound feed; the other keeps running. */
  stopLocalVideoSource(source: WabidbVideoSource, tell = true): void {
    const sender = this.senders.get(source);
    if (!sender) return;
    if (tell) this.say({ source });
    this.senders.delete(source);
    this.pendingSenders.delete(source);
    this.smallSince.delete(source);
    if (!sender.step) this.cfg.onPaused?.(source, false);
    sender.stop();
    setLocalPreview(this, source, null);
    tellTrouble(this, `own:${source}`, null);
  }

  /** Compatibility: stop every outbound feed. */
  stopLocalVideo(): void {
    for (const source of this.activeSources) this.stopLocalVideoSource(source);
  }

  /** There may be room on the line again, or time has passed. */
  private goOn(): void {
    if (this.closed) return;
    const now = performance.now();
    this.pump(now);
    if (now - this.lookedAtOthers >= LOOK_AT_OTHERS_EVERY_MS) {
      this.lookedAtOthers = now;
      this.lookAtOthers(now);
      this.lookAtVoices(now);
    }
    if (now - this.lookedAt >= LOOK_EVERY_MS) {
      this.lookedAt = now;
      this.lookAtMine(now);
    }
  }

  /** Sends pieces of pictures while there is room for them: on the own line, and on that of the weakest viewer. */
  private pump(now: number): void {
    let waiting = [...this.senders.values()].filter(sender => sender.waiting.length);
    if (!waiting.length) return;
    if (!this.canSend()) {
      for (const sender of waiting) sender.drop();
      return;
    }
    if (this.limit === 0) return;
    const perSecond = Math.min(this.pace, (this.limit ?? Infinity) * 1.2);
    this.purse = Math.min(perSecond / 4, this.purse + perSecond * (now - this.purseAt) / 1000);
    this.purseAt = now;
    while (this.purse > 0 && waiting.length) {
      const sender = waiting[this.turn++ % waiting.length];
      const piece = sender.waiting[0], bytes = piece.payload.length + PIECE_WORDS;
      if (!this.line.hasRoom(bytes)) return;
      sender.waiting.shift();
      piece.at = Math.round(now);
      this.pictureAt = now;
      this.socket.emit('wabidb-media', piece);
      this.line.took(bytes);
      this.purse -= bytes;
      this.countersOf(sender.source).envelopesSent++;
      waiting = waiting.filter(one => one.waiting.length);
    }
  }

  /** How big the own pictures may be now. */
  private lookAtMine(now: number): void {
    const live = this.activeSources;
    if (!live.length) return;
    this.heed(now);
    this.pace = Math.min(this.pace * 2, live.reduce((sum, source) => sum + CEILING[source], 0));
    const { count } = this;
    for (const sender of this.senders.values()) {
      count.due += sender.due;
      count.held += sender.held;
      sender.due = sender.held = 0;
    }
    // A picture a second says little in half a second: count until there are a few.
    if (count.due >= 4 || now - count.since > 2_000) {
      this.heldUp = count.held > count.due * TOO_MANY_HELD;
      this.count = { due: 0, held: 0, since: now };
    }
    this.room.most = live.reduce((sum, source) => sum + roomUsed(source), 0);
    this.room.look(now, this.heldUp || this.line.late() > STRAINED_MS ? 1 : 0, this.line.tight ? this.line.carries : undefined);
    if (this.limit === 0) return; // everything stands still for a moment and goes on as it was
    for (const [source, sender] of this.senders) {
      const own = stepFor(source, shareOf(source, this.room.value, live), sender.step);
      const plan = own && this.limited(source, live, own, sender.step);
      if (!plan !== !sender.step) this.cfg.onPaused?.(source, !plan);
      sender.use(plan);
      const weak = this.lasting(source, weaknessOf(source, sender.step), now);
      sender.weak = weak === 'off' ? null : weak;
      // When it is small for somebody else's line, this person has nothing to do about it.
      tellTrouble(this, `own:${source}`, weaknessOf(source, own?.step ?? null) ? weak : null);
    }
  }

  /** The weak line of somebody else makes a picture small at most: whether there is one is for this line to say. */
  private limited(source: WabidbVideoSource, live: WabidbVideoSource[], own: PicturePlan, before: PicturePlan['step'] | null): PicturePlan {
    if (this.limit === null || this.limit >= this.room.value) return own;
    const smallest = STEPS[source][STEPS[source].length - 1];
    return stepFor(source, shareOf(source, this.limit, live), before) ?? { step: smallest, kilobits: smallest.least };
  }

  private lasting(source: WabidbVideoSource, weak: PictureWeakness | null, now: number): PictureWeakness | null {
    if (!weak) { this.smallSince.delete(source); return null; }
    if (!this.smallSince.has(source)) this.smallSince.set(source, now);
    return weak !== 'small' || now - this.smallSince.get(source)! >= SMALL_FOR_MS ? weak : null;
  }

  /** What the lines of the others have room for, from now on. */
  private heed(now: number): void {
    const before = this.limit;
    this.limit = this.limitOf(this.activeSources, now);
    if (this.limit === 0 && before !== 0) this.stoppedAt = now;
    if (before === 0 && this.limit !== 0 && now - this.stoppedAt > OLD_MS) for (const sender of this.senders.values()) sender.drop();
  }

  /** Whether the voices have room as they are, on this line and on those of the others. */
  private lookAtVoices(now: number): void {
    const { voices, line } = this, theirs = [...this.delays.voices.values()];
    const late = Math.max(0, ...[...theirs, ...this.delays.pictures.values()].map(delay => delay.look()));
    voices.look(now, line.measured ? line.late() : 0, late, now - this.pictureAt < PICTURES_JUST_NOW_MS);
    const bytes = voices.trial(now, theirs.filter(delay => now - delay.cameAt < VOICE_COMES_MS).length);
    if (bytes) line.tryWith(bytes, longer => voices.tried(performance.now(), longer));

    // The others hear it at once, and again and again while it holds, because somebody may have come later.
    if (!voices.stuck && (voices.thin ? now - (this.askedThin ?? -Infinity) >= SAY_EVERY_MS : this.askedThin !== null)) {
      this.say({ voice: voices.thin ? 'thin' : 'full' });
      this.askedThin = voices.thin ? now : null;
    }
    const asked = [...this.thinFor.values()].some(until => until > now);
    const shape = voices.thin || asked ? 'thin' : 'full';
    if (shape !== this.shape) this.cfg.onVoice?.(this.shape = shape);
    if (voices.stuck !== this.stuck) {
      this.cfg.onVoiceStuck?.(this.stuck = voices.stuck);
      tellTrouble(this, 'own:voice', this.stuck ? 'gone' : null);
    }
    // With more than two people the sound of a screen is there for all the others, whatever one of them has room for.
    const screen = this.senders.get('screen');
    const quiet = !!screen && (!screen.step || voices.thin || (!this.cfg.shared && (asked || this.limit === 0)));
    if (quiet !== this.screenQuiet) this.cfg.onScreenSound?.(this.screenQuiet = quiet);
  }

  private limitOf(live: WabidbVideoSource[], now: number): number | null {
    let limit = Infinity;
    for (const [from, { room, until, without }] of this.said) {
      if (until < now) { this.said.delete(from); continue; }
      const gets = live.filter(source => !without?.includes(source));
      if (!gets.length) continue;
      const floor = !this.cfg.shared ? 0 : least(gets, without ? FLOOR_WITH_HELP : FLOOR);
      // They mean the pictures they get. That is so much of all of them.
      limit = Math.min(limit, Math.max(room, floor) / gets.reduce((sum, source) => sum + shareOf(source, 1, live), 0));
    }
    return limit === Infinity ? null : limit;
  }

  // --------------------------------------------------------------------------
  // Receiving
  // --------------------------------------------------------------------------

  /** Called by WabidbMediaRelay for every inbound `wabidb-media` message. */
  handleRemoteEnvelope(raw: any): void {
    const env = parseWabidbMediaEnvelope(raw);
    if (this.closed || !env || env.kind !== 'video' || env.sessionId !== this.sessionId) return;
    // Socket-scoped self-filter (WO-1c) — the relay's handler already applied
    // its own check; this mirrors it so same-account two-device video flows
    // (userId equality is only a fallback for older servers).
    const isSelf = raw?.senderSocket
      ? raw.senderSocket === this.socket.id
      : env.userId === this.userId;
    if (isSelf) return;
    this.diag.receiver.envelopesReceived++;
    const now = performance.now();
    if (env.ended) {
      this.hear(env, String(raw.senderSocket ?? env.userId), now);
      return;
    }
    const key = videoStreamKey(env.userId, env.source);
    this.deaf = env.at === undefined;
    this.viewer.piece(key, env.at, env.payload.length + PIECE_WORDS, now);
    if (env.at !== undefined) this.cameLate('pictures', key, env.at, now);
    this.cameAt.set(key, now);
    this.pictureAt = now;
    tellTrouble(this, key, env.weak ?? null);
    const frame = this.reassembler.push(env);
    if (!frame) return;
    this.receiverOf(key, env).push(frame, now);
    this.keepPlaying();
  }

  /** A piece of somebody's voice came. It needs its room on the line as well. `at`: its sender's clock, from 0 whenever it begins. */
  voiceCame(key: string, at: number, payload: string): void {
    if (!this.stopListening) return;
    const now = performance.now();
    this.viewer.voice(payload.length + VOICE_WORDS, now);
    if (at === 0) this.delays.voices.delete(key);
    this.cameLate('voices', key, at, now);
  }

  private cameLate(what: 'voices' | 'pictures', key: string, at: number, now: number): void {
    let delay = this.delays[what].get(key);
    if (!delay) this.delays[what].set(key, delay = new Delay());
    delay.came(at, now);
  }

  /** Words about a picture, or to whoever sends one. */
  private hear(env: WabidbMediaEnvelope, from: string, now: number): void {
    if (env.source) {
      if (env.goesOn) return;
      const key = videoStreamKey(env.userId, env.source);
      // Without this the last picture would stay on screen.
      if (!env.why) { this.forgetPicture(key); return; }
      // Only for now: it keeps its place, with a word in it.
      this.rest(key);
      tellTrouble(this, key, 'off');
      return;
    }
    if (env.ask) {
      if (!this.known.has(from)) this.pace = FIRST_ROOM;
      this.known.add(from);
      for (const [source, sender] of this.senders) if (!env.of || env.of === videoStreamKey(this.userId, source)) sender.askedForFull();
    }
    if (env.room !== undefined) {
      this.said.set(from, { room: env.room, until: now + SAID_LASTS_MS, without: env.without });
      this.heed(now); // whatever still went out would come on top of what waits there already
    }
    if (env.voice === 'thin') {
      this.thinFor.set(from, now + SAID_LASTS_MS);
      // Whoever says so gets no pictures, and maybe never saw one of these.
      const shows = [...this.senders.values()].filter(({ step }) => step).map(({ source }) => source);
      if (shows.length && now - this.showedAt > SHOW_EVERY_MS) {
        this.showedAt = now;
        this.say({ shows });
      }
    } else if (env.voice) this.thinFor.delete(from);
    for (const source of env.shows ?? []) {
      const key = videoStreamKey(env.userId, source);
      if (!this.cameAt.has(key)) this.cameAt.set(key, now);
    }
  }

  private receiverOf(key: string, env: WabidbMediaEnvelope): PictureReceiver {
    let receiver = this.receivers.get(key);
    if (!receiver) this.receivers.set(key, receiver = new PictureReceiver({
      waitMs: this.cfg.jitterBufferTargetMs ?? SHOWN_AFTER_MS,
      giveUpMs: this.cfg.gapRecoveryTimeoutMs ?? GAP_RECOVERY_MS,
      needFull: () => this.askFull(key),
      forgetPieces: () => this.reassembler.clearStream(env.userId, env.source),
      show: stream => setWabidbRemoteVideoStream(key, stream, this, this.viewSessionId),
      countDecoded: () => { this.diag.receiver.framesDecoded++; },
      fail: this.fail
    }));
    return receiver;
  }

  /** Asks for a full picture, at most once a second. */
  private askFull(of?: string): void {
    const now = performance.now();
    if (now - this.askedAt < 1_000 || !this.canSend()) return;
    this.askedAt = now;
    this.say({ ask: 'full', of });
  }

  /** One timer for all pictures that wait to be shown. */
  private keepPlaying(): void {
    if (this.playTimer !== null || this.closed || ![...this.receivers.values()].some(receiver => receiver.isWaiting)) return;
    this.playTimer = globalThis.setInterval(() => {
      const now = performance.now();
      for (const receiver of this.receivers.values()) receiver.play(now);
      if (![...this.receivers.values()].some(receiver => receiver.isWaiting)) this.stopPlaying();
    }, PLAY_EVERY_MS);
  }

  private stopPlaying(): void {
    if (this.playTimer !== null) globalThis.clearInterval(this.playTimer);
    this.playTimer = null;
  }

  /** Whether the pictures of the others come through, and what may come of them. */
  private lookAtOthers(now: number): void {
    const { viewer, told } = this, people = new Map<string, WabidbVideoSource[]>();
    for (const key of this.cameAt.keys()) {
      const [person, source] = splitStreamKey(key);
      people.set(person, [...(people.get(person) ?? []), source ?? 'camera']);
    }
    const sends = [...people.values()];
    // With more than two people everybody gets the same pictures, and an older app sends what it wants: then the server helps.
    const helped = this.wish?.can === true && (!!this.cfg.shared || this.deaf);
    viewer.offers = helped ? offersFor(sends) : null;
    viewer.noRoom = helped && this.voices.thin;
    const room = viewer.look(now, this.line.measured ? this.line.late() : null);
    this.wishFor(helped);
    this.sayWhatIsMissing(now, helped);
    if (!sends.length && told.room === null) return;
    for (const [key, receiver] of this.receivers) if (key.endsWith(':screen')) receiver.paintAgain(now);

    const gets = sends.map(sources => sources.filter(source => !viewer.leftOut.includes(source))).filter(sources => sources.length);
    const each = room === null ? null : Math.round(shareOfEach(room, gets.map(sources => helped ? least(sources, FLOOR_WITH_HELP) : 0)));
    const without = helped ? viewer.leftOut.join() : '';
    // At once when it stops or goes on, otherwise now and then.
    const atOnce = !each !== !told.room || (each === null) !== (told.room === null) || without !== told.without;
    const pause = atOnce ? 0 : each === told.room ? SAY_EVERY_MS : 1_000;
    if ((each !== null || told.room !== null) && now - told.at >= pause) {
      this.say({ room: each ?? PLENTY, ...(helped && { without: [...viewer.leftOut] as WabidbVideoSource[] }) });
      this.told = { room: each, at: now, without };
    }
  }

  /** The server leaves out what this line has no room for. As long as nobody knows whether it can, a line that is known to be
   *  weak asks for all of it: the first pictures would keep it busy for many seconds. */
  private wishFor(helped: boolean): void {
    const { wish, voices, viewer } = this;
    if (helped) wish?.want([...viewer.without, ...(voices.thin ? ['screen-sound' as const] : [])]);
    else wish?.want(wish.can === null && this.cfg.shared && voices.thin ? EVERYTHING : []);
  }

  /** A word where a picture is missing, and why. */
  private sayWhatIsMissing(now: number, helped: boolean): void {
    const { viewer, out } = this, known = [...this.cameAt];
    this.out = viewer.without;
    for (const [key, at] of known) {
      const source = key.endsWith(':screen') ? 'screen' : 'camera';
      if (this.out.includes(source)) {
        // What is on a screen can still be read when it is a little old.
        if (now - at > 1_000) tellTrouble(this, key, this.receivers.has(key) && (source === 'screen' || now - at <= STILL_FOR_MS) ? 'still' : 'off');
      } else if (out.includes(source)) this.cameAt.set(key, now); // it takes a moment to get here
      else if (now - at > GONE_MS && source === 'camera') tellTrouble(this, key, 'gone');
    }
    if (viewer.holding && !viewer.away) return; // only for a moment
    const some = helped && known.some(([key]) => key.endsWith(':camera')) && this.out.includes('camera');
    tellTrouble(this, 'own:view', !known.length ? null : viewer.away ? 'off' : some ? 'small' : null);
  }

  /** The person wants to see the pictures that their line has no room for. */
  showAgain(): void {
    this.viewer.comeBack(performance.now());
    this.lookedAtOthers = -Infinity;
    this.goOn();
  }

  /** Stop decoding/exposing one remote feed (`stableUserId` + optional source). */
  stopRemoteUser(rawUserId: string, source?: WabidbVideoSource): void {
    const keys = source ? [videoStreamKey(rawUserId, source)] : this.pictures().filter(key => key.startsWith(`${stableUserPrefix(rawUserId)}:`));
    for (const key of keys) this.forgetPicture(key);
  }

  /** Every picture of somebody else that anything is known about. */
  private pictures(): string[] {
    return [...new Set([...this.receivers.keys(), ...this.cameAt.keys(), ...(troubles.get(this)?.keys() ?? [])])].filter(key => !key.startsWith('own:'));
  }

  private forgetPicture(key: string): void {
    this.rest(key);
    this.receivers.get(key)?.close();
    this.receivers.delete(key);
    setWabidbRemoteVideoStream(key, null, this, this.viewSessionId);
    tellTrouble(this, key, null);
  }

  /** Nothing comes of this picture until a weak line has room for it again. */
  private rest(key: string): void {
    this.receivers.get(key)?.rest();
    this.cameAt.delete(key);
    this.viewer.forget(key);
    this.reassembler.clearStream(...splitStreamKey(key));
  }

  stopAll(): void {
    this.closed = true;
    this.stopLocalVideo();
    for (const key of this.pictures()) this.forgetPicture(key);
    this.stopPlaying();
    tellTrouble(this, 'own:voice', null);
    tellTrouble(this, 'own:view', null);
    this.wish?.close();
    this.stopListening?.();
    this.stopListening = null;
  }
}
