// What is in a recorded file: its streams, how long it is, which tones are in the sound and which
// colours are in the picture. For the check on call recordings; needs ffmpeg and ffprobe.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
const RATE = 16_000, WIDE = 96, HIGH = 54;

export async function streams(file) {
	const { stdout } = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=format_name,duration:stream=codec_type,codec_name,width,height,duration', '-of', 'json', file]);
	const { format, streams } = JSON.parse(stdout);
	return { container: format.format_name, says: Number(format.duration) || null, streams: streams.map((s) => [s.codec_type, s.codec_name, s.width && `${s.width}x${s.height}`].filter(Boolean).join(' ')) };
}

/** Loudness of one tone in a piece of sound. A clean tone at full volume is 1. */
function tone(samples, hertz) {
	let a = 0, b = 0;
	for (let i = 0; i < samples.length; i++) { const t = 2 * Math.PI * hertz * i / RATE; a += samples[i] * Math.cos(t); b += samples[i] * Math.sin(t); }
	return 2 * Math.hypot(a, b) / samples.length;
}

/** The loudness of each tone in every `step` seconds of the file, from second `from` on. */
export async function tones(file, hertz, step = 0.5, from = 0) {
	const { stdout } = await run('ffmpeg', ['-v', 'error', '-i', file, '-map', '0:a:0', '-af', 'aresample=async=1:first_pts=0', '-ac', '1', '-ar', String(RATE), '-ss', String(from), '-f', 'f32le', '-'], { encoding: 'buffer', maxBuffer: 2 ** 30 });
	const all = new Float32Array(stdout.buffer.slice(stdout.byteOffset, stdout.byteOffset + stdout.byteLength - stdout.byteLength % 4));
	const size = Math.round(RATE * step), out = [];
	for (let at = 0; at + size <= all.length; at += size) out.push(hertz.map((one) => tone(all.subarray(at, at + size), one)));
	return { seconds: all.length / RATE, rows: out };
}

/** How much of the picture each colour fills, `fps` times a second, from second `from` on. A colour is [r, g, b]. */
export async function colours(file, wanted, fps = 2, from = 0) {
	const { stdout } = await run('ffmpeg', ['-v', 'error', '-i', file, '-map', '0:v:0', '-vf', `fps=${fps}:start_time=0,scale=${WIDE}:${HIGH}:flags=area`, '-pix_fmt', 'rgb24', '-ss', String(from), '-f', 'rawvideo', '-'], { encoding: 'buffer', maxBuffer: 2 ** 30 });
	const size = WIDE * HIGH * 3, rows = [];
	for (let at = 0; at + size <= stdout.length; at += size) {
		const count = wanted.map(() => 0);
		for (let i = at; i < at + size; i += 3) wanted.forEach(([r, g, b], n) => {
			if (Math.abs(stdout[i] - r) + Math.abs(stdout[i + 1] - g) + Math.abs(stdout[i + 2] - b) < 120) count[n]++;
		});
		rows.push(count.map((one) => one / (WIDE * HIGH)));
	}
	return { seconds: rows.length / fps, rows };
}

/** The share of rows in which value `n` is over `least`. */
export const share = (rows, n, least) => rows.length ? rows.filter((row) => row[n] >= least).length / rows.length : 0;

/** When something that was off comes on, in seconds. */
export const starts = (rows, n, least, step) => rows.flatMap((row, i) => (i && row[n] >= least && rows[i - 1][n] < least ? [i * step] : []));

export async function frame(file, at, out) { await run('ffmpeg', ['-v', 'error', '-y', '-ss', String(at), '-i', file, '-frames:v', '1', '-vf', 'scale=480:-1', '-q:v', '6', out]); }
