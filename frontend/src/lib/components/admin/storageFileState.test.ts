import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { isDiskProblem, storageDiskLabelKey } from './storageFileState';

test('a closed file without bytes is no damage, an open one is', () => {
	expect(storageDiskLabelKey({ revoked: false, onDisk: true })).toBe('storage_center.on_disk');
	expect(storageDiskLabelKey({ revoked: true, onDisk: true })).toBe('storage_center.on_disk');
	expect(storageDiskLabelKey({ revoked: true, onDisk: false })).toBe('storage_center.not_on_disk');
	expect(storageDiskLabelKey({ revoked: false, onDisk: false })).toBe('storage_center.bytes_missing');
	expect([[true, true], [true, false], [false, true], [false, false]].map(([revoked, onDisk]) => isDiskProblem({ revoked, onDisk }))).toEqual([false, false, false, true]);
});

test('Admin › Storage asks it for the words and for the red', () => {
	const screen = readFileSync(new URL('./StorageCenter.svelte', import.meta.url), 'utf8');
	expect(screen).toContain('class:bad={isDiskProblem(file)}');
	expect(screen).toContain('$_(storageDiskLabelKey(file))');
});
