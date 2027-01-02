import { beforeEach, expect, mock, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { readable } from 'svelte/store';

let asked: string[] = [];
let answer = true;
mock.module('$lib/confirm', () => ({ confirmAction: async (options: { title: string }) => { asked.push(options.title); return answer; } }));
mock.module('$lib/i18n', () => ({ _: readable((key: string, options: { values: { name: string } }) => `${key} ${options?.values.name}`) }));
const { NotSent, withoutPlace, setPhotoPlaceOut } = await import('./photoPlace');

const LIB = join(import.meta.dir, '..');
const photo = () => new File([readFileSync(join(LIB, '../../test/fixtures/place/photo.jpg'))], 'boat.jpg', { type: 'image/jpeg', lastModified: 1000 });
const dashcam = () => new File([Buffer.from('\0\0\0\x10ftypisomxxxx\0\0\0\x18moov\0\0\0\x10gps \0\0\0\0\0\0\0\0', 'latin1')], 'drive.mp4', { type: 'video/mp4' });
const says = async (file: File) => (await file.text()).includes('ATLANTIC');

beforeEach(() => { asked = []; answer = true; setPhotoPlaceOut(true); });

test('a photo goes without its place, under its own name', async () => {
	const file = photo(), sent = await withoutPlace(file);
	expect([await says(file), await says(sent)]).toEqual([true, false]);
	expect([sent.name, sent.type, sent.size]).toEqual([file.name, file.type, file.size]);
	// An upload that began with the place in it is found by this time, and must not go on with this file.
	expect(sent.lastModified).not.toBe(file.lastModified);
	expect(await withoutPlace(sent)).toBe(sent);
	expect(asked).toEqual([]);
});

test('whoever wants to keep the place keeps it', async () => {
	setPhotoPlaceOut(false);
	const file = photo();
	expect(await withoutPlace(file)).toBe(file);
});

test('a place that cannot be taken out is said before sending', async () => {
	const file = dashcam();
	expect(await withoutPlace(file)).toBe(file);
	expect(asked).toEqual(['photo_place.left_title drive.mp4']);
	answer = false;
	await expect(withoutPlace(dashcam())).rejects.toBeInstanceOf(NotSent);
});

test('a file that cannot be read goes on as it is', async () => {
	const file = photo();
	file.slice = () => { throw new Error('gone'); };
	expect(await withoutPlace(file)).toBe(file);
});

test('no way out forgets it', () => {
	const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
		entry.isDirectory() ? files(join(dir, entry.name)) : /\.(svelte|ts)$/.test(entry.name) && !/\.(test|fixture)\.ts$/.test(entry.name) ? [join(dir, entry.name)] : []);
	const ways = files(LIB).filter((file) => /new FormData\(|\/api\/upload\/resumable\/|\bencryptAttachmentForChannel\(\s*channelId, file\b(?!:)|createDataChannel\('file/.test(readFileSync(file, 'utf8')));
	const forgot = ways.filter((file) => !readFileSync(file, 'utf8').includes('await withoutPlace(')).map((file) => relative(LIB, file));
	// Fonts have no place, and everything that is sealed in chat goes through the orchestrator.
	expect(forgot).toEqual(['whiteboard/fontAssets.ts']);
	expect(ways.length).toBeGreaterThan(9);
	expect(ways.map((file) => relative(LIB, file))).toContain('p2pFileTransfer.ts');
});
