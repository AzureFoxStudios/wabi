const ENDINGS: Record<string, string> = {
	'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif', 'image/avif': 'avif', 'image/svg+xml': 'svg'
};
const ENDING = /\.([a-z][a-z0-9]{1,4}|7z|3mf)$/i;

/**
 * A title as a file name: without the characters Windows refuses, and with an ending. One that has
 * none, such as "Image 3", gets it from the kind of file or from its address.
 */
export function fileName(title: string, type = '', address = ''): string {
	const name = title.replace(/ *[\\/:*?"<>|\u0000-\u001f][\\/:*?"<>|\u0000-\u001f ]*/g, ' ').trim().replace(/^\.+|[. ]+$/g, '') || 'file';
	if (ENDING.test(name)) return name;
	const ending = ENDINGS[type] ?? ENDING.exec(address.replace(/[?#].*$/, ''))?.[1];
	return ending ? `${name}.${ending}` : name;
}
