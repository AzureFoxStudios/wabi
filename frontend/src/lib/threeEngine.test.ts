import { expect, test } from 'bun:test';
import { isOwnModelPart } from './threeEngine';

const PAGE = 'https://wabi.example/';
const own = (part: string, model = 'https://wabi.example/uploads/part.gltf') => isOwnModelPart(part, model, PAGE);

test('a model brings its own parts and calls no other site', () => {
	expect(own('https://wabi.example/uploads/part.bin')).toBe(true);
	expect(own('data:image/png;base64,AA==')).toBe(true);
	expect(own('blob:https://wabi.example/1f0c')).toBe(true); // a picture inside the file
	for (const other of ['https://tracker.example/seen.png', '//tracker.example/seen.png', 'http://wabi.example/x.png',
		'https://wabi.example.evil.example/x.png', 'https://wabi.example:8443/x.png', 'ftp://wabi.example/x', 'file:///etc/hosts', 'http://['])
		expect([other, own(other)]).toEqual([other, false]);
});

test('a model of another address may use that address, and one from this device none', () => {
	expect(own('https://files.example/parts/a.png', 'https://files.example/m.gltf')).toBe(true);
	expect(own('https://wabi.example/a.png', 'https://files.example/m.gltf')).toBe(false);
	expect(own('a.png', 'blob:https://wabi.example/77')).toBe(false);
	expect(own('data:,x', 'blob:https://wabi.example/77')).toBe(true);
});
