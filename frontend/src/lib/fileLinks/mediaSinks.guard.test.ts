/**
 * Every place that shows or loads a file of the server must go through the link
 * code, or it breaks the day an owner turns plain file links off. This reads the
 * source text: it cannot prove what happens at run time, and it misses an address
 * that is put together somewhere else. `uploadKeeper` still repairs what is drawn
 * in the page; what code loads by itself it cannot repair.
 */
import { expect, test } from 'bun:test';
import { Glob } from 'bun';
import { ALLOWED } from './mediaSinks.allowlist';

const SRC = new URL('../../', import.meta.url).pathname;
/** Calls that give an address its link, or that are known to be fed by one. */
const SIGNING = /\b(mediaUrl|shownUrl|signUploadUrl|signedUploadUrl|fetchUpload|getFileUrl|resolveAttachmentUrl|resolveAlbumAssetUrl|resolveForumFileUrl|resolvePlaceAssetUrl|resolveFrontendMetadataAssetUrl)\(/;
/** Words that say "this address may be a stored file". */
const FILE_ADDRESS = /(attachment_?url|file_?url|avatar|banner|overlayUrl|profile_?picture|emoji\.url|emojiUrl|gifUrl|imageUrl|\.picture\b|(?:^|[^a-zA-Z.])(?:source|src)\b)/i;

const SINKS: { kind: string; find: RegExp }[] = [
	{ kind: 'markup', find: /\b(?:src|poster)=\{((?:[^{}]|\{[^{}]*\})*)\}/g },
	{ kind: 'link', find: /<a\b[^>]*?\bhref=\{((?:[^{}]|\{[^{}]*\})*)\}[^>]*\bdownload/g },
	{ kind: 'style', find: /url\((["']?(?:\$\{|\{)(?:[^{}]|\{[^{}]*\})*\})/g },
	{ kind: 'load', find: /(?<![.\w])fetch\(\s*([^,)]+)/g },
	{ kind: 'load', find: /\bloadAsync\(\s*([^)]*\)?)/g },
	{ kind: 'image', find: /\b(?:image|img|audio|video|next)\.src\s*=\s*([^;]+);/gi }
];

async function sinks(): Promise<string[]> {
	const found: string[] = [];
	for await (const path of new Glob('**/*.{ts,svelte}').scan(SRC)) {
		if (/\.test\.ts$|^lib\/fileLinks\/|^lib\/showcase\//.test(path)) continue;
		const text = await Bun.file(SRC + path).text();
		for (const { kind, find } of SINKS) {
			for (const match of text.matchAll(find)) {
				const value = match[1].trim();
				if (FILE_ADDRESS.test(value) && !SIGNING.test(value)) found.push(`${path} ${kind}: ${value.replace(/\s+/g, ' ').slice(0, 80)}`);
			}
		}
	}
	return [...new Set(found)].sort();
}

// GOOD TEST. Caught: two views of a call showed pictures from the server without a signed link.
//   Fixed in 26f3a54bc.
test('no file of the server is shown or loaded without its link', async () => {
	const all = await sinks();
	const unexplained = all.filter((sink) => !ALLOWED.some(({ where }) => sink.startsWith(where)));
	expect(unexplained).toEqual([]);
	// An entry nothing needs any more would hide the next mistake.
	expect(ALLOWED.filter(({ where }) => !all.some((sink) => sink.startsWith(where))).map(({ where }) => where)).toEqual([]);
	expect(ALLOWED.every(({ why }) => why.length > 15)).toBe(true);
});
