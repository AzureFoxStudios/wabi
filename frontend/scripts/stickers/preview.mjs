/**
 * node scripts/stickers/preview.mjs /path/to/preview.mp4
 * Decode the distributed WebPs in Chromium and mux the same tracks Wabi plays.
 * Requires Chromium with ImageDecoder plus ffmpeg with libx264 and AAC.
 */
import { chromium } from 'playwright';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import assert from 'node:assert/strict';

const output = process.argv[2];
if (!output?.endsWith('.mp4')) throw new Error('Provide the destination .mp4 file');
const root = new URL('../../static/stickers/parcel-pals/', import.meta.url);
const pack = JSON.parse(await readFile(new URL('../../src/lib/stickers/parcel-pals.json', import.meta.url)));
const stories = [
	['airmail', 'On my|way', 'First class, weather permitting.', '#223950'],
	['detour', 'Wrong|turn', 'Bean had the map upside down.', '#304D51'],
	['tea', 'In hot|water', 'We did say we’d stop for tea.', '#53374B'],
	['shelter', 'Got you|covered', 'One umbrella. Room for two.', '#263E59'],
	['nap', 'Out of|office', 'Back in five. Maybe ten.', '#403B5E'],
	['parcel', 'Special|delivery', 'The parcel signed for itself.', '#20515B'],
	['cheers', 'We did|it!', 'A little late. A lot of confetti.', '#263858'],
	['heart', 'Sending|love', 'For you, from Miso and Bean.', '#53374B']
];
const fps = 20;
let total = 0;
const scenes = stories.map(([id, title, line, bg]) => {
	const item = pack.items.find(row => row.id === id);
	const time = item.durationMs ? item.durationMs + (item.motion === 'once' ? 350 : 0) : 2000;
	const scene = { ...item, title, line, bg, start: total, frames: time * fps / 1000 };
	total += time;
	return scene;
});
const cues = scenes.filter(s => s.sound);
const mix = cues.map((s, i) => '[' + (i+1) + ':a]adelay=' + s.start + ':all=1[cue' + i + '];').join('')
	+ cues.map((_, i) => '[cue' + i + ']').join('') + 'amix=inputs=' + cues.length + ':normalize=0,apad[a]';
const browser = await chromium.launch({ executablePath: process.env.WABI_BROWSER_EXECUTABLE || undefined });
let ff;
try {
	const page = await browser.newPage();
	await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: '<canvas width="1280" height="720"></canvas>' }));
	await page.goto('http://127.0.0.1/');
	await page.evaluate(() => {
		const canvas = document.querySelector('canvas'), c = canvas.getContext('2d');
		const ink = '#1E3146', pop = '#C93E34', cream = '#FFF3DB', teal = '#267D87';
		function path(points, stroke, size) {
			c.beginPath();
			points.forEach(([x,y], i) => i ? c.lineTo(x,y) : c.moveTo(x,y));
			c.strokeStyle = stroke; c.lineWidth = size; c.stroke();
		}
		function label(text, font, x, y, color = ink, spacing = 0, max = 550) {
			c.fillStyle = color; c.font = font; c.letterSpacing = spacing + 'px';
			c.fillText(text, x, y, max);
		}
		function envelope(x, y) {
			c.save(); c.translate(x,y); c.rotate(-.13);
			c.lineWidth = 3.5; c.strokeStyle = ink;
			c.beginPath(); c.roundRect(0,0,60,42,5); c.stroke();
			path([[2,3],[30,25],[58,3]], ink, 3.5);
			path([[3,40],[22,20]], ink, 3); path([[57,40],[38,20]],ink,3);
			for (let i=0;i<3;i++) path([[-30+i*6,7+i*11],[-8,7+i*11]], pop, 3);
			c.restore();
		}
		function stamp(bg) {
			c.save(); c.translate(921,357); c.rotate(.032);
			c.fillStyle = '#EACFA7'; c.fillRect(-289,-285,592,592);
			c.fillStyle = bg; c.fillRect(-296,-296,592,592);
			for (let side = 0; side < 4; side++) {
				for (let i=-280;i<296;i+=32) {
					c.fillStyle = cream; c.beginPath(); c.arc(i,-296,7.8,0,2*Math.PI); c.fill();
				}
				c.rotate(Math.PI*.5);
			}
			c.strokeStyle = '#FFFFFF5E'; c.lineWidth = 2; c.strokeRect(-277,-277,554,554);
			c.restore();
		}
		window.begin = async (scene, encoded) => {
			document.querySelector('canvas').width = 1280;
			const data = Uint8Array.from(atob(encoded), ch => ch.charCodeAt(0));
			const decoder = new ImageDecoder({ type: 'image/webp', data });
			await decoder.tracks.ready;
			const count = decoder.tracks.selectedTrack.frameCount;
			const expected = (scene.durationMs || 50) / 50;
			if (count !== expected) throw new Error(scene.id + ' frame count ' + count + ' vs ' + expected);
			let last;
			window.render = async (i, n, all) => {
				if (i < count) {
					last?.close();
					last = (await decoder.decode({ frameIndex: i })).image;
					if (count > 1 && last.duration !== 50000) throw new Error('unexpected frame duration ' + last.duration);
				}
				c.fillStyle = cream; c.fillRect(0,0,1280,720);
				c.lineJoin = 'round'; c.lineCap = 'butt';
				for (let x = -22; x < 1312; x += 90) for (const y of [0,720]) {
					path([[x,y+16],[x+32,y-16]], pop, 18);
					path([[x+45,y+16],[x+77,y-16]], teal, 18);
				}
				c.lineCap = 'round';
				envelope(104,76);
				label('WABI   /   PARCEL PALS','900 22px Lato, sans-serif',194,103,ink,2.6);
				path([[76,145],[554,145]], '#DFC5A1', 2);
				const [one,two] = scene.title.split('|');
				label(one,'bold 112px "Liberation Serif", serif',72,277,ink,-3.5,489);
				label(two,'bold italic 116px "Liberation Serif", serif',72,386,pop,-3.5,489);
				label(scene.line,'500 29px Lato, sans-serif',78,462,ink,0,480);
				label(':sticker/' + scene.name + ':','bold 21px "Liberation Mono", monospace',79,527,teal);
				const fraction = (i+1) / scene.frames;
				for (let j=0;j<all;j++) {
					const start = 83 + 47*j;
					path([[start,620],[start+30,620]],'#E2CDB1',6);
					if (j<=n) path([[start,620],[start + 30*(j===n ? fraction : 1),620]],j===n ? pop : teal,6);
				}
				label('0' + (n+1) + ' / 0' + all,'bold 22px "Liberation Mono", monospace',472,627);
				stamp(scene.bg);
				c.imageSmoothingEnabled = true;
				c.imageSmoothingQuality = 'high';
				c.drawImage(last,656,93,530,530);
				if (i === scene.frames-1) { last.close(); decoder.close(); }
				return canvas.toDataURL('image/png').split(',')[1];
			};
			return count;
		};
	});
	ff = spawn('ffmpeg', ['-nostdin', '-n', '-v', 'error', '-threads', '2', '-framerate', String(fps),
		'-f', 'image2pipe', '-i', 'pipe:0', ...cues.flatMap(s => ['-i', fileURLToPath(new URL(s.id + '.wav',root))]),
		'-filter_complex', mix, '-map', '0:v', '-map', '[a]', '-c:v', 'libx264', '-threads', '3', '-crf', '16',
		'-preset', 'fast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-ar', '48000', '-b:a', '128k', '-t',
		String(total/1000), '-movflags', '+faststart', output], { stdio: ['pipe','ignore','inherit'] });
	const closed = once(ff, 'close');
	ff.stdin.on('error', () => {});
	for (const [index, scene] of scenes.entries()) {
		const encoded = (await readFile(new URL(scene.id + '.webp',root))).toString('base64');
		const frames = await page.evaluate(tuple => window.begin(...tuple), [scene, encoded]);
		for (let i=0; i<scene.frames; i++) {
			const data = await page.evaluate(args => window.render(...args), [i,index,scenes.length]);
			if (ff.stdin.destroyed) throw new Error('Video encoder stopped');
			if (!ff.stdin.write(Buffer.from(data,'base64'))) await Promise.race([once(ff.stdin,'drain'),closed]);
		}
		console.log(scene.id, frames, 'decoded frames, starts at', scene.start, 'ms');
	}
	ff.stdin.end();
	assert.equal((await closed)[0], 0);
	console.log('Preview length', total, 'ms,', cues.length, 'cues');
} finally {
	if (ff && ff.exitCode === null) ff.kill();
	await browser.close();
}
