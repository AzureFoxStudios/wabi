/**
 * Change notes: one small Markdown file for one change, in `changes/<folder>/<name>.md`.
 * Read by the web app (Settings › About, and every Lore project that has such a folder) and by
 * `scripts/changes.mjs`. How to write one: changes/README.md. No imports, so that both can use it.
 */

export const CHANGE_KINDS = ['new', 'better', 'fixed'] as const;
export type ChangeKind = (typeof CHANGE_KINDS)[number];

/** Notes wait in this folder until they go live; then the folder is a date. */
export const NEXT = 'next';

export interface ChangeNote {
	/** The path in the project. */
	path: string;
	/** `next`, a date, or whatever a project calls its folders. */
	release: string;
	/** Null when the file does not say one of the three. */
	kind: ChangeKind | null;
	/** Where in the app: "Chat", "Profile". */
	area: string;
	/** A few words that put the note on top, large and with its picture; empty for all the others. */
	headline: string;
	/** For everybody, in Markdown. */
	text: string;
	/** For whoever runs a server, in Markdown; empty when there is nothing to do or to know. */
	hosts: string;
	/** Pull requests, for whoever wants the code. */
	prs: number[];
	/** A file name in the same folder. */
	picture: string | null;
	/** What the picture shows, in words. */
	pictureText: string;
}

export interface ChangeRelease {
	id: string;
	notes: ChangeNote[];
}

const PATH = /^changes\/(?:([^/]+)\/)?([^/]+)\.md$/i;
const HOSTS = /^##[ \t]+hosts[ \t]*$/im;

export function isChangeNotePath(path: string): boolean {
	const found = PATH.exec(path);
	return !!found && found[2].toLowerCase() !== 'readme';
}

/** Reads what is there. A file without a head is still a note; `noteProblems` says what is missing. */
export function readChangeNote(path: string, source: string): ChangeNote {
	const text = source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
	const head = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(text);
	const said = new Map<string, string>();
	for (const line of head?.[1].split('\n') ?? []) {
		const at = line.indexOf(':');
		if (at > 0) said.set(line.slice(0, at).trim().toLowerCase(), line.slice(at + 1).trim());
	}
	const body = head ? text.slice(head[0].length) : text;
	const split = HOSTS.exec(body);
	const kind = (said.get('kind') ?? '').toLowerCase() as ChangeKind;
	return {
		path,
		release: PATH.exec(path)?.[1] ?? NEXT,
		kind: CHANGE_KINDS.includes(kind) ? kind : null,
		area: said.get('area') ?? '',
		headline: said.get('headline') ?? '',
		text: (split ? body.slice(0, split.index) : body).trim(),
		hosts: split ? body.slice(split.index + split[0].length).trim() : '',
		prs: (said.get('pr') ?? '').split(/[\s,]+/).map((one) => Number(one.replace(/^#/, ''))).filter((one) => Number.isInteger(one) && one > 0),
		picture: said.get('picture') || null,
		pictureText: said.get('picture-text') ?? ''
	};
}

/** What Wabi's own notes have to hold. Other projects may write theirs as they like. */
export function noteProblems(note: ChangeNote): string[] {
	const problems: string[] = [];
	if (!note.kind) problems.push(`"kind" has to be one of: ${CHANGE_KINDS.join(', ')}`);
	if (!note.area) problems.push('"area" is missing: where in Wabi, in one or two words');
	if (!note.text && !note.hosts) problems.push('there is no text');
	if (note.text.length > 600) problems.push(`the text has ${note.text.length} characters; 600 is the most`);
	if (note.headline.length > 40) problems.push(`the headline has ${note.headline.length} characters; 40 is the most`);
	if (/[*_`#[\]:]/.test(note.headline)) problems.push('"headline" is plain words, without Markdown or a colon');
	if (note.headline && !note.text) problems.push('a headline needs a text for everybody');
	if (/^#/m.test(note.text)) problems.push('the text has a heading; only "## Hosts" is one');
	if (note.picture && !/^[a-z0-9][a-z0-9._-]*\.(?:webp|png|jpg)$/.test(note.picture)) problems.push('"picture" has to be the name of a webp, png or jpg file in the same folder');
	if (note.picture && !note.pictureText) problems.push('"picture-text" is missing: what the picture shows, for whoever cannot see it');
	return problems;
}

/** The headline, or the first line as plain words, for a row in a list. */
export function noteTitle(note: ChangeNote): string {
	if (note.headline) return note.headline;
	const line = (note.text || note.hosts).split('\n').find((one) => one.trim()) ?? '';
	return line.replace(/^\s*[-*]\s+/, '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[*`]/g, '').trim();
}

/** What waits comes first, then the newest folder. `2026-12-28-2` is newer than `2026-12-28`. */
export function groupChangeNotes(notes: readonly ChangeNote[]): ChangeRelease[] {
	const folders = new Map<string, ChangeNote[]>();
	for (const note of notes) folders.set(note.release, [...(folders.get(note.release) ?? []), note]);
	const rank = (note: ChangeNote) => (note.kind ? CHANGE_KINDS.indexOf(note.kind) : CHANGE_KINDS.length);
	return [...folders.entries()]
		.sort(([a], [b]) => (a === NEXT ? -1 : b === NEXT ? 1 : b.localeCompare(a, 'en', { numeric: true })))
		.map(([id, held]) => ({ id, notes: held.sort((a, b) => rank(a) - rank(b) || a.area.localeCompare(b.area, 'en') || a.path.localeCompare(b.path, 'en')) }));
}

/** The day a folder is named after, or null: `2026-12-28` and `2026-12-28-2` are both 28 December. */
export function releaseDay(id: string): Date | null {
	const found = /^(\d{4})-(\d{2})-(\d{2})(?:-\d+)?$/.exec(id);
	if (!found) return null;
	const day = new Date(Number(found[1]), Number(found[2]) - 1, Number(found[3]));
	return day.getMonth() === Number(found[2]) - 1 && day.getDate() === Number(found[3]) ? day : null;
}
