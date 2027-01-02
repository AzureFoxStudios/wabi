/** An older server says neither `lost` nor `unfinished`. */
export type OnDisk = {
	revoked: boolean;
	onDisk: boolean;
	/** Why nobody gets what was uploaded. */
	lost?: 'missing' | 'changed' | 'unreadable' | null;
	/** Its upload has not ended, so nothing went missing. */
	unfinished?: boolean;
};

/** Only a file that should open and cannot is damage. A closed one may have been erased. */
export const isDiskProblem = (file: OnDisk): boolean => !file.revoked && (Boolean(file.lost) || (!file.onDisk && !file.unfinished));

/** The words for whether a file's bytes are there. They do not say who took them away. */
export function storageDiskLabelKey(file: OnDisk): string {
	if (!isDiskProblem(file)) return file.onDisk ? 'storage_center.on_disk' : 'storage_center.not_on_disk';
	return file.lost === 'changed' ? 'storage_center.other_bytes' : file.lost === 'unreadable' ? 'storage_center.unreadable' : 'storage_center.bytes_missing';
}

/** What whoever runs the server can do about them. One that cannot be read is still in its place. */
export function whatHelps(files: OnDisk[]): string[] {
	const lost = files.filter(isDiskProblem);
	const unreadable = lost.filter((file) => file.lost === 'unreadable').length;
	return [...(lost.length > unreadable ? ['storage_center.lost_fix'] : []), ...(unreadable ? ['storage_center.unreadable_fix'] : [])];
}
