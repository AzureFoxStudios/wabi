type OnDisk = { revoked: boolean; onDisk: boolean };

/** Only a file that should open and has no bytes is damage. A closed one may have been erased. */
export const isDiskProblem = (file: OnDisk): boolean => !file.onDisk && !file.revoked;

/** The words for whether a file's bytes are there. They do not say who took them away. */
export function storageDiskLabelKey(file: OnDisk): string {
	if (file.onDisk) return 'storage_center.on_disk';
	return isDiskProblem(file) ? 'storage_center.bytes_missing' : 'storage_center.not_on_disk';
}
