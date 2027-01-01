import { expect, test } from 'bun:test';
import { fileName } from './fileName';

test('a file keeps its real name', () => {
	expect(fileName('heron.PNG', 'image/jpeg', '/uploads/abc.webp')).toBe('heron.PNG');
	expect(fileName('part.3mf')).toBe('part.3mf');
});

test('a title without an ending gets one from the kind of file or from its address', () => {
	expect(fileName('Image 3', '', '/uploads/abc.webp?exp=1&sig=a.b')).toBe('Image 3.webp');
	expect(fileName('Journal picture 2026-12-31', 'image/png')).toBe('Journal picture 2026-12-31.png');
	expect(fileName('Raft 0.41', '', 'https://wabi.example/uploads/raft.jpg')).toBe('Raft 0.41.jpg');
	expect(fileName('Notes')).toBe('Notes');
});

test('no computer refuses it', () => {
	expect(fileName('a/b: "c"?.md')).toBe('a b c .md');
	expect(fileName('..')).toBe('file');
});
