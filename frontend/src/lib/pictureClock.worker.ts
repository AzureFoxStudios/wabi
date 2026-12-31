/** Says when it is time for the next picture: see pictureClock.ts. A message carries the new pause in ms. */
let timer: ReturnType<typeof setInterval> | undefined;
self.onmessage = ({ data }: MessageEvent<number>) => {
	clearInterval(timer);
	timer = setInterval(() => self.postMessage(0), data);
};
