/**
 * The <video> of the Linux app, as WebKitGTK 2.54 and newer make it: its player comes a moment after the stream was
 * set. When the video is muted by then, or is muted later, while nobody sees it, the player sleeps, and one that plays
 * a live stream is never woken up. Seen in 2.54.5 (muted by then) and in Playwright's WebKit 26.5 (muted later, too);
 * the lines are in `MediaPlayerPrivateGStreamer.cpp` (managePlayerSuspend).
 */
export class LinuxAppVideo {
	nodeName = 'VIDEO';
	playsInline = false;
	/** One for each player: what it plays, and whether it shows pictures. */
	readonly players: { stream: MadeUpStream; awake: boolean }[] = [];
	private silent = false;
	private stream: MadeUpStream | null = null;
	private due: ReturnType<typeof setTimeout> | undefined;

	get muted(): boolean { return this.silent; }
	set muted(silent: boolean) {
		this.silent = silent;
		if (silent) for (const player of this.players) player.awake = false;
	}
	get srcObject(): MadeUpStream | null { return this.stream; }
	set srcObject(stream: MadeUpStream | null) {
		this.stream = stream;
		clearTimeout(this.due);
		if (stream) this.due = setTimeout(() => this.players.push({ stream, awake: !this.silent }));
	}
	/** Whoever sits in front of it hears the stream as well. */
	get heard(): boolean { return !this.silent && !!this.stream?.getAudioTracks().length; }
	async play(): Promise<void> {}
}

type MadeUpTrack = { kind: string; id: string; stop(): void };
const madeUpTrack = (id: string): MadeUpTrack => ({ kind: id === 'microphone' ? 'audio' : 'video', id, stop() {} });
/** `new MadeUpStream('camera', 'microphone')`: a track for every word, sound where the word is `microphone`. */
export class MadeUpStream {
	private tracks: MadeUpTrack[];
	constructor(...tracks: (string | MadeUpTrack[])[]) {
		this.tracks = tracks.flatMap((one) => (typeof one === 'string' ? [madeUpTrack(one)] : one));
	}
	getTracks() { return [...this.tracks]; }
	getAudioTracks() { return this.tracks.filter(({ kind }) => kind === 'audio'); }
	getVideoTracks() { return this.tracks.filter(({ kind }) => kind === 'video'); }
	/** Another camera in the same stream. */
	swap(id: string) { this.tracks = [...this.getAudioTracks(), madeUpTrack(id)]; }
}

const LINUX_APP = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/60.5 Safari/605.1.15';
const CHROME = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.0.0 Safari/537.36';

/** Runs as if in the Linux app, or in Chrome. */
export async function inBrowser(which: 'the Linux app' | 'Chrome', run: () => Promise<void>): Promise<void> {
	const before = (['navigator', 'MediaStream'] as const).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const);
	Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { userAgent: which === 'Chrome' ? CHROME : LINUX_APP } });
	Object.defineProperty(globalThis, 'MediaStream', { configurable: true, value: MadeUpStream });
	try { await run(); } finally {
		for (const [name, was] of before) {
			if (was) Object.defineProperty(globalThis, name, was);
			else delete (globalThis as Record<string, unknown>)[name];
		}
	}
}

/** Until what is due by now has happened. */
export const aMoment = (): Promise<void> => new Promise((done) => setTimeout(done, 5));
