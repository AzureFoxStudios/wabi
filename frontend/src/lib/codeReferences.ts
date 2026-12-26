/**
 * `^c/src/app.ts:12-20` names lines of a project file. Outside its own project the room comes first:
 * `^c/#project/src/app.ts`. Signs that would end the link early are written as %20 and the like.
 */
export interface CodeReference { path: string; startLine?: number; endLine?: number; channelId: string }
type Room = { id: string; name: string; type?: string };

const REFERENCE = /(?<![\w\\/])\^c\/(?:#([^/\s]+)\/)?([^\s\])}>,;]+?)(?::(\d+)(?:-(\d+))?)?(?=[\s.!?,;)\]}>]*(?:\s|$))/g;
const encode = (text: string) => text.replace(/[%\s\])}>,;:]|[.!?]$/g, (sign) => `%${sign.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`);
function decode(text: string): string {
	try { return decodeURIComponent(text); } catch { return text; }
}

export function codeReferenceText(room: Room, path: string, rooms: readonly Room[]): string {
	// Two projects may share a name; the id is never shared.
	const alone = rooms.filter((other) => other.type === 'lore' && other.name === room.name).length === 1;
	const name = alone && !/[\s/%]/.test(room.name) ? room.name : room.id;
	return `^c/#${name}/${path.split('/').map((part) => encode(part)).join('/')}`;
}

/** Text with its code links in a form people read: `src/my app.ts:12`. `show` makes each one safe for its place. */
export function readableCodeReferences(text: string, show: (path: string) => string): string {
	return text.replace(REFERENCE, (_whole, _name, written: string, start?: string, end?: string) => show(`${decode(written)}${start ? `:${start}${end ? `-${end}` : ''}` : ''}`));
}

/** The code links in a message. Without a project they mean the room's own, so only a project room has such. */
export function parseCodeReferences(text: string, rooms: readonly Room[], currentRoom: string): CodeReference[] {
	const readable = text.replace(/```[\s\S]*?(?:```|$)|(`+)[\s\S]*?\1/g, (code) => ' '.repeat(code.length));
	const projects = rooms.filter((room) => room.type === 'lore');
	const found: CodeReference[] = [];
	for (const [, name, written, start, end] of readable.matchAll(REFERENCE)) {
		const named = name ? projects.filter((room) => room.id === name || room.name === name) : projects.filter((room) => room.id === currentRoom);
		if (named.length !== 1) continue;
		const path = decode(written);
		if (path.split('/').includes('..')) continue;
		const reference = { path, channelId: named[0].id, startLine: start ? Number(start) : undefined, endLine: end ? Number(end) : undefined };
		if (!found.some((other) => other.path === path && other.channelId === reference.channelId && other.startLine === reference.startLine && other.endLine === reference.endLine)) found.push(reference);
	}
	return found;
}
