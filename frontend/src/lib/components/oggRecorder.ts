import type OpusRecorder from 'opus-recorder';
import { headerFirst } from '../oggPages';

/** What is used of a MediaRecorder here, so that the one below can stand in for it. */
export type SoundRecorder = Pick<MediaRecorder, 'state' | 'mimeType' | 'ondataavailable' | 'onstop' | 'stop'> & { start(timeslice?: number): void | Promise<void> };

/**
 * Records a microphone into an .ogg file with the encoder the calls use. For the Linux app: its engine has a
 * MediaRecorder, but on Mint and Ubuntu that one refuses every kind of sound file, or says yes to MP4 and delivers nothing.
 */
export class OggRecorder implements SoundRecorder {
	readonly mimeType = 'audio/ogg;codecs=opus';
	state: RecordingState = 'inactive';
	ondataavailable: SoundRecorder['ondataavailable'] = null;
	onstop: SoundRecorder['onstop'] = null;
	private encoder: OpusRecorder | null = null;
	constructor(private readonly stream: MediaStream, private readonly bitsPerSecond: number) {}

	async start(): Promise<void> {
		this.state = 'recording';
		const { default: Encoder } = await import('opus-recorder');
		const context = new AudioContext({ sampleRate: 48000 });
		try {
			const encoder = this.encoder = new Encoder({
				sourceNode: context.createMediaStreamSource(this.stream),
				numberOfChannels: 1, encoderSampleRate: 48000, encoderBitRate: this.bitsPerSecond, monitorGain: 0, streamPages: true,
				encoderPath: new URL('opus-recorder/dist/encoderWorker.min.js', import.meta.url).href
			});
			const pages: Uint8Array[] = [];
			encoder.ondataavailable = headerFirst((page) => { pages.push(page); });
			encoder.onstop = () => {
				this.ondataavailable?.call(this as never, { data: new Blob(pages as BlobPart[], { type: this.mimeType }) } as BlobEvent);
				void encoder.close().catch(() => undefined);
				void context.close().catch(() => undefined);
				this.onstop?.call(this as never, new Event('stop'));
			};
			await encoder.start();
			// Stopped while it was still getting ready.
			if (this.state !== 'recording') await encoder.stop();
		} catch (error) {
			this.state = 'inactive';
			void context.close().catch(() => undefined);
			throw error;
		}
	}

	stop(): void {
		this.state = 'inactive';
		void this.encoder?.stop();
	}
}
