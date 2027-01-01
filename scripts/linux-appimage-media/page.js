// What a call and a chat need from the web engine. Every line begins with "ok" or "MISSING".
(async () => {
	const tell = (text) => webkit.messageHandlers.probe.postMessage(text);
	const wait = (ms) => new Promise((done) => setTimeout(done, ms));
	const within = (ms, work) => Promise.race([work, wait(ms).then(() => { throw new Error(`nothing for ${ms / 1000} s`); })]);
	let missing = 0;
	const check = async (name, work) => {
		try { tell(`ok ${name}: ${await work()}`); } catch (error) { missing += 1; tell(`MISSING ${name}: ${error.name}: ${error.message}`); }
	};
	const must = (right, what) => { if (!right) throw new Error(what); return what; };
	window.gl = document.createElement('canvas').getContext('webgl'); // WebCodecs end the page without it (mediaCapabilities.ts)

	const sound = new AudioContext({ sampleRate: 48000 });
	let stream;
	await check('microphone', async () => {
		stream = await within(15000, navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false } }));
		return `"${stream.getAudioTracks()[0].label}"`;
	});
	// Only now: a page that nobody clicked in may sound while it has a microphone, not before.
	await check('sound', async () => {
		await within(8000, sound.resume());
		const from = sound.currentTime;
		await wait(1000);
		return must(sound.currentTime - from > 0.5, `${(sound.currentTime - from).toFixed(2)} s of sound in one second`);
	});
	await check('what the microphone hears', async () => {
		const ear = sound.createAnalyser(), wave = new Float32Array(ear.fftSize), tones = new Uint8Array(ear.frequencyBinCount);
		sound.createMediaStreamSource(stream).connect(ear);
		let loudest = 0, tone = 0;
		for (let i = 0; i < 60; i += 1) {
			await wait(50);
			ear.getFloatTimeDomainData(wave);
			const loud = Math.sqrt(wave.reduce((sum, x) => sum + x * x, 0) / wave.length);
			if (loud > loudest) { loudest = loud; ear.getByteFrequencyData(tones); tone = Math.round((tones.indexOf(Math.max(...tones)) * sound.sampleRate) / ear.fftSize); }
		}
		return must(loudest > 0.01 && tone > 400 && tone < 480, `a tone of ${tone} Hz, loudness ${loudest.toFixed(3)}`);
	});
	await check('a sound that is read in one go', async () => { // stickers
		const samples = 12000, wav = new DataView(new ArrayBuffer(44 + samples * 2));
		[...'RIFF    WAVEfmt                     data    '].forEach((letter, at) => wav.setUint8(at, letter.charCodeAt(0)));
		for (const [at, value] of [[4, 36 + samples * 2], [16, 16], [24, 24000], [28, 48000], [40, samples * 2]]) wav.setUint32(at, value, true);
		for (const [at, value] of [[20, 1], [22, 1], [32, 2], [34, 16]]) wav.setUint16(at, value, true);
		for (let i = 0; i < samples; i += 1) wav.setInt16(44 + i * 2, 9000 * Math.sin(i / 8), true);
		const heard = await within(8000, sound.decodeAudioData(wav.buffer));
		return must(Math.abs(heard.duration - 0.5) < 0.05, `${heard.duration.toFixed(2)} s`);
	});
	await check('pictures of a call', async () => {
		let pieces = 0;
		const encoder = new VideoEncoder({ output: () => { pieces += 1; }, error: (error) => tell(`encoder: ${error}`) });
		encoder.configure({ codec: 'vp8', width: 320, height: 180, bitrate: 300_000, framerate: 24, latencyMode: 'realtime' });
		const canvas = Object.assign(document.createElement('canvas'), { width: 320, height: 180 });
		canvas.getContext('2d').fillRect(0, 0, 320, 180);
		for (let i = 0; i < 10; i += 1) { const frame = new VideoFrame(canvas, { timestamp: i * 40_000 }); encoder.encode(frame, { keyFrame: i === 0 }); frame.close(); await wait(40); }
		await within(8000, encoder.flush());
		return must(pieces === 10, `${pieces} of 10 pictures`);
	});
	await check('a video in a chat', async () => { // last, because this one ends the whole page when parts are missing
		const video = Object.assign(document.createElement('video'), { muted: true, src: '/video.webm' });
		document.body.append(video);
		await within(8000, video.play());
		for (let i = 0; i < 160 && video.currentTime <= 0.5; i += 1) await wait(50); // the first video of an engine takes its time
		return must(video.videoWidth === 320 && video.currentTime > 0.5, `${video.videoWidth} pixels wide, at ${video.currentTime.toFixed(2)} s`);
	});
	tell(`DONE ${missing}`);
})().catch((error) => webkit.messageHandlers.probe.postMessage(`MISSING the check itself: ${error}`));
