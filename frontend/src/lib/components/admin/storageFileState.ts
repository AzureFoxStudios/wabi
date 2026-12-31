/** `lost`: the last start did not find what was uploaded. Other bytes may be there. An older server does not say it. */
type OnDisk = { revoked: boolean; onDisk: boolean; lost?: boolean };

/** Only a file that should open and cannot is damage. A closed one may have been erased. */
export const isDiskProblem = (file: OnDisk): boolean => !file.revoked && (!file.onDisk || file.lost === true);

/** The words for whether a file's bytes are there. They do not say who took them away. */
export function storageDiskLabelKey(file: OnDisk): string {
	if (!isDiskProblem(file)) return file.onDisk ? 'storage_center.on_disk' : 'storage_center.not_on_disk';
	return file.onDisk ? 'storage_center.other_bytes' : 'storage_center.bytes_missing';
}
