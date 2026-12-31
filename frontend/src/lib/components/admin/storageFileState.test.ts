import { expect, test } from 'bun:test';
import { isDiskProblem, storageDiskLabelKey } from './storageFileState';

test('a closed file without bytes is no damage, an open one is', () => {
	expect(storageDiskLabelKey({ revoked: false, onDisk: true })).toBe('storage_center.on_disk');
	expect(storageDiskLabelKey({ revoked: true, onDisk: true })).toBe('storage_center.on_disk');
	expect(storageDiskLabelKey({ revoked: true, onDisk: false })).toBe('storage_center.not_on_disk');
	expect(storageDiskLabelKey({ revoked: false, onDisk: false })).toBe('storage_center.bytes_missing');
	// Other bytes than the uploaded ones: nobody can open those either.
	expect(storageDiskLabelKey({ revoked: false, onDisk: true, lost: true })).toBe('storage_center.other_bytes');
	expect(storageDiskLabelKey({ revoked: false, onDisk: false, lost: true })).toBe('storage_center.bytes_missing');
	expect(storageDiskLabelKey({ revoked: true, onDisk: true, lost: true })).toBe('storage_center.on_disk');
	expect([[true, true], [true, false], [false, true], [false, false]].map(([revoked, onDisk]) => isDiskProblem({ revoked, onDisk }))).toEqual([false, false, false, true]);
});
