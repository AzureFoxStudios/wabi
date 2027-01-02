/** The clock of a recorded picture (callRecordingVideo.ts): told once how many milliseconds a frame lasts, it ticks from then on. */
self.onmessage = ({ data }: MessageEvent<number>) => { setInterval(() => self.postMessage(0), data); };

export {};
