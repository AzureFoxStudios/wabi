/** An older server says neither `lost` nor `published`. */
export type OnDisk = {
	revoked: boolean;
	onDisk: boolean;
	/** Why nobody gets what was uploaded. */
	lost?: 'missing' | 'changed' | 'unreadable' | null;
	/** `false`: its upload never ended, or it is older than the server's records of files. */
	published?: boolean;
};

/** Only a file that should open and cannot is damage. A closed one may have been erased. */
export const isDiskProblem = (file: OnDisk): boolean => !file.revoked && (Boolean(file.lost) || (!file.onDisk && file.published !== false));

/** The words for whether a file's bytes are there. They do not say who took them away. */
export function storageDiskLabelKey(file: OnDisk): string {
	if (!isDiskProblem(file)) return file.onDisk ? 'storage_center.on_disk' : 'storage_center.not_on_disk';
	return file.lost === 'changed' ? 'storage_center.other_bytes' : file.lost === 'unreadable' ? 'storage_center.unreadable' : 'storage_center.bytes_missing';
}
