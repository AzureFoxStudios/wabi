/**
 * AudioWorklet for smooth playback of incoming opus-decoded PCM data.
 * Registers as 'wabidb-audio-playback' processor.
 *
 * Plain JS (not TS) on purpose: AudioWorklet modules must be loaded as
 * classic scripts, so this file is referenced via `new URL(...)` and served
 * as-is by the bundler. `AudioWorkletProcessor` / `registerProcessor` are
 * globals in the AudioWorkletGlobalScope.
 */

// Senders ship 40 ms pages over a TCP socket, so audio lands in uneven bursts. Playing each
// page the moment it lands turns every late burst into a hole, so playback holds a small
// reserve first (a jitter buffer) and only starts once that reserve is in hand.
//  start: reserve held on a steady link: three pages
//  max: the most delay a rough link may earn
//  step: one page more reserve after each hole
//  headroom: backlog allowed above the reserve before skipping ahead
//  slack: backlog above the reserve that is left alone: a stall's burst is free reserve, while it is of use
//  resume: running dry and resuming this fast is the link, not a pause in talk
const USUAL = { start: 120, max: 320, step: 40, headroom: 400, slack: 240, resume: 500 };
// A thin voice comes in pages of 120 ms, because somebody's line is weak. Such a line stalls for a
// second now and then. What was said meanwhile comes late in one go: it is played, not skipped.
// And it leaves out the pages in which nobody speaks.
const THIN = { start: 240, max: 480, step: 120, headroom: 1200, slack: 360, resume: 1500 };
const THIN_PAGE_MS = 100; // pages from here on are those of a thin voice
const KEPT_MS = 2000; // never more than this, whatever comes in one go
const QUIET = 0.01; // below this peak a block is a pause between words
const PAUSE_MS = 60; // running dry after so much quiet is one as well (the codec makes it a little louder)
const LULL_MS = 20; // so much quiet ahead, and nobody hears that playback waits there for a longer reserve
const CALM_MS = 30000; // this long without a hole gives one step back
const SPARE_MS = 60000; // what of the backlog was never needed for so long is no reserve, only delay
const SPARE_MOST = 4; // so many times longer it takes on a line that did need it a little later

class WabidbAudioPlaybackWorklet extends AudioWorkletProcessor {
  constructor() {
    super();
    // Bounded ring: a stalled/backgrounded client must not play minutes of
    // old conversation after returning. No allocations in the render loop.
    this.buffer = new Float32Array(this.samples(KEPT_MS));
    this.readIndex = 0;
    this.length = 0;
    this.reported = false;
    this.sinceReport = 0;
    this.sinceTick = 0;
    // What the listener would hear as trouble, counted for the call's connection details:
    // samples thrown away because audio arrived faster than it could be played (a cut), and
    // the times playback ran out of audio mid-stream (a gap).
    this.cutSamples = 0;
    this.gaps = 0;
    this.trimmedSamples = 0; // pauses dropped to catch up: not heard, so not a cut
    this.playing = false;
    this.hold = USUAL;
    this.target = this.samples(USUAL.start);
    this.waited = 0; // frames spent holding a part-filled reserve with nothing new arriving
    this.sinceDry = Infinity; // frames since playback last ran dry in the middle of a word
    this.calm = 0; // frames played since the last hole
    this.quietFor = 0; // frames of quiet played just now
    this.grows = false; // the pages got longer: the reserve still has to
    this.patience = 1; // how many times SPARE_MS
    this.gaveBack = false; // some of the backlog went, and there was no hole since
    this.ended = false; // nothing more comes: the browser would go on asking for as long as the page is open
    this.watchSpare();
    this.port.onmessage = ({ data }) => {
      if (data?.type === 'end') this.ended = true;
      if (data?.type === 'reset') {
        this.length = 0;
        this.readIndex = 0;
        this.sinceReport = 0;
        this.reported = false;
        this.playing = false;
        this.waited = 0;
        this.sinceDry = Infinity;
        this.grows = false;
        this.watchSpare();
        return;
      }
      if (data?.type === 'pieces') {
        const before = this.target;
        this.hold = data.ms >= THIN_PAGE_MS ? THIN : USUAL;
        this.target = Math.min(this.samples(this.hold.max), Math.max(this.samples(this.hold.start), this.target));
        this.grows = this.playing && this.target > before;
        return;
      }
      const pcm = data?.pcm;
      if (!(pcm instanceof Float32Array)) return;
      // Audio back this soon after running dry means the reserve was too thin for this link.
      if (!this.playing && this.sinceDry < this.samples(this.hold.resume)) {
        this.target = Math.min(this.samples(this.hold.max), this.target + this.samples(this.hold.step));
        this.calm = 0;
      }
      this.sinceDry = Infinity;
      this.waited = 0;
      const count = Math.min(pcm.length, this.buffer.length);
      const overflow = Math.max(0, this.length + count - this.buffer.length);
      this.drop(overflow);
      this.cutSamples += pcm.length - count;
      let writeIndex = (this.readIndex + this.length) % this.buffer.length;
      for (let i = pcm.length - count; i < pcm.length; i++) {
        this.buffer[writeIndex] = Number.isFinite(pcm[i]) ? pcm[i] : 0;
        writeIndex = (writeIndex + 1) % this.buffer.length;
      }
      this.length += count;
      // Too far behind (a burst after a stall, or a sender clock running fast): skip ahead to
      // the reserve in one move instead of shaving a sliver off every page from then on.
      if (this.length > this.target + this.samples(this.hold.headroom)) this.drop(this.length - this.target);
    };
  }

  samples(ms) {
    return Math.round((sampleRate * ms) / 1000);
  }

  /** Nothing is played until the reserve is in hand again. */
  pause() {
    this.playing = false;
    this.waited = 0;
    this.grows = false;
    this.watchSpare();
  }

  /** From now on: the least that was in hand, in how many frames, and what of it goes in the next pauses. */
  watchSpare() {
    this.least = Infinity;
    this.watched = 0;
    this.spare = 0;
  }

  /** True when the next `frames` samples are a pause: no peak worth hearing. */
  quietAhead(frames) {
    for (let i = 0; i < frames; i++) {
      const sample = this.buffer[(this.readIndex + i) % this.buffer.length];
      if (sample > QUIET || sample < -QUIET) return false;
    }
    return true;
  }

  drop(count) {
    if (count <= 0) return;
    this.readIndex = (this.readIndex + count) % this.buffer.length;
    this.length -= count;
    this.cutSamples += count;
  }

  process(_inputs, outputs) {
    if (this.ended) return false;
    const output = outputs[0];
    if (!output || output.length === 0) return true;

    for (const channel of output) channel.fill(0);
    const frames = output[0].length;
    this.sinceTick += frames;
    if (this.sinceDry !== Infinity) this.sinceDry += frames;
    if (!this.playing && this.length > 0) {
      // Start once the reserve is in hand. If the talker stopped before it filled, play the
      // tail out now so the end of a sentence is not held back until they speak again.
      this.waited += frames;
      if (this.length >= this.target || this.waited >= this.target) this.playing = true;
    }
    let count = 0;
    let ranDry = false;
    if (this.playing) {
      // Behind after a late burst: catch up by dropping pauses between words, which nobody
      // hears, before it ever comes to skipping speech.
      if ((this.spare >= frames || this.length > this.target + this.samples(this.hold.slack) + frames) && this.quietAhead(frames)) {
        this.readIndex = (this.readIndex + frames) % this.buffer.length;
        this.length -= frames;
        this.trimmedSamples += frames;
        this.spare = Math.max(0, this.spare - frames);
      }
      // A longer reserve begins where nobody speaks, or with the next hole.
      const lull = this.samples(LULL_MS);
      if (this.grows && this.length < this.target && this.length >= lull && this.quietAhead(lull)) this.pause();
      else count = Math.min(frames, this.length);
      for (let i = 0; i < count; i++) {
        const sample = this.buffer[this.readIndex];
        for (const channel of output) channel[i] = sample;
        this.quietFor = sample > QUIET * 2 || sample < -QUIET * 2 ? 0 : this.quietFor + 1;
        this.readIndex = (this.readIndex + 1) % this.buffer.length;
      }
      this.length -= count;
      this.sinceReport += count;
      this.calm += count;
      if (this.calm >= this.samples(CALM_MS)) {
        this.calm = 0;
        this.target = Math.max(this.samples(this.hold.start), this.target - this.samples(this.hold.step));
      }
      // On a steady line one page less than the reserve is in hand just before the next one lands.
      this.least = Math.min(this.least, this.length);
      this.watched += count;
      const spare = Math.max(0, this.least - this.target + this.samples(this.hold.step));
      this.spare = Math.min(this.spare, spare); // it was needed since: then it stays
      if (this.watched >= this.samples(SPARE_MS * this.patience)) {
        this.watchSpare();
        this.spare = spare;
        this.gaveBack ||= spare > 0;
      }
      // Running dry after audio had been playing is one gap, however long the silence lasts.
      // Playback then waits for the reserve again instead of stuttering page by page. When a thin
      // voice stops after a word it is no gap, and the one that a longer reserve begins with is
      // not the fault of the link.
      if (this.playing && count < frames) {
        const paused = this.hold === THIN && this.quietFor >= this.samples(PAUSE_MS);
        if (!paused) {
          this.gaps++;
          if (this.gaveBack) this.patience = Math.min(SPARE_MOST, this.patience * 2);
          this.gaveBack = false;
        }
        this.sinceDry = paused || this.grows ? Infinity : 0;
        this.pause();
        ranDry = true;
      }
    }
    // `rendered` proves the processor consumed PCM, not that a physical speaker is audible.
    // Silence is valid audio; do not require someone to talk. While holding the reserve the
    // numbers still go out (as `waiting`) so connection details never freeze on an old value.
    // Running dry is said at once: nothing more is posted while it stays dry.
    const due = !this.reported || this.sinceTick >= sampleRate / 10;
    if (ranDry || (due && (count > 0 || this.sinceReport > 0 || this.length > 0))) {
      this.port.postMessage({
        type: this.sinceReport > 0 ? 'rendered' : 'waiting',
        samples: this.sinceReport,
        buffered: this.length,
        target: this.target,
        cutSamples: this.cutSamples,
        trimmedSamples: this.trimmedSamples,
        gaps: this.gaps
      });
      this.sinceReport = 0;
      this.sinceTick = 0;
      this.reported = true;
    }

    return true;
  }
}

registerProcessor('wabidb-audio-playback', WabidbAudioPlaybackWorklet);
