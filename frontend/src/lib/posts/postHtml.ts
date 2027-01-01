/**
 * A post as the Reader shows it (ReaderTabImpl.svelte): real headings, so that Contents has something
 * to say, the lines with a label as rows, and each picture at the line it is named after.
 * Every piece of the author's text goes through the Reader's own renderer, which cleans it; what is
 * put around the pieces is written here. The styles are in styles/components/reader-post.css.
 */
import { escapeReaderHtml, renderReaderHtml, renderReaderLine, type ReaderRenderOptions } from '$lib/components/readerTabHelpers';
import type { ReaderPost } from '$lib/readerWorkspace';
import { shownUrl } from '$lib/fileLinks/uploadLinkStore';
import { drawnPlace, holdUnderCovers, putPieces, tagsInPiece, takePieces } from '$lib/hiddenWords';
import { countEntries, groupEntries, placePictures, readPost, type PostBlock, type PostEntry } from './postParts';

type Picture = ReaderPost['pictures'][number];

export interface PostPage {
	/** On top, before the title. */
	cover: string;
	body: string;
}

export function renderPost(content: string, pictures: readonly Picture[], openLabel: string, options: ReaderRenderOptions = {}): PostPage {
	// Hidden words come last, each under its cover, so that no heading, label or row can show them.
	const { text, pieces } = takePieces(content);
	const post = readPost(text);
	const placed = placePictures(post, pictures);
	const words = (text: string) => renderReaderHtml(text, 'markdown', { ...options, breaks: true });
	const size = (picture: Picture) => (picture.width && picture.height ? ` width="${Number(picture.width)}" height="${Number(picture.height)}"` : '');
	// A button, because a press opens it large. ReaderTabImpl listens for the number.
	const drawn = (picture: Picture, alt: string) =>
		`<button type="button" class="post-picture" data-post-picture="${pictures.indexOf(picture)}" title="${escapeReaderHtml(openLabel)}">` +
		`<img src="${escapeReaderHtml(shownUrl(picture.shown))}" alt="${escapeReaderHtml(alt)}"${size(picture)} loading="lazy"></button>`;

	const story = (entry: PostEntry, picture: Picture) =>
		`<section class="post-story">${drawn(picture, entry.label)}<div><p class="post-story__label"><strong>${escapeReaderHtml(entry.label)}</strong></p>${words(entry.text)}</div></section>`;
	const rows = (entries: readonly PostEntry[]) => entries.length
		? `<dl class="post-rows">${groupEntries(entries).map((group) => `<div><dt>${escapeReaderHtml(group.label)}</dt><dd>${group.entries.map((entry) => words(entry.text)).join('')}</dd></div>`).join('')}</dl>`
		: '';
	const block = (one: PostBlock) => {
		if (one.kind === 'text') return words(one.text);
		return one.entries.flatMap((entry) => { const picture = placed.of.get(entry); return picture ? [story(entry, picture)] : []; }).join('') +
			rows(one.entries.filter((entry) => !placed.of.has(entry)));
	};

	const body = [
		...post.lead.map(block),
		...post.sections.map((section) => {
			const count = countEntries(section);
			return `<h${section.level}${count > 1 ? ` data-count="${count}"` : ''}>${escapeReaderHtml(section.title)}</h${section.level}>${section.blocks.map(block).join('')}`;
		}),
		placed.rest.length ? `<div class="post-strip">${placed.rest.map((picture) => drawn(picture, picture.alt)).join('')}</div>` : ''
	].join('');
	// A block of code would close the paragraph around it, and leave its cover there.
	const covered = holdUnderCovers(putPieces(body.replace(new RegExp(`<p>(${drawnPlace('(\\d+)')})</p>`, 'g'), (alone, place, piece) => (pieces[piece]?.block ? place : alone)), (piece, inLink) => {
		const hidden = pieces[piece];
		return hidden && (hidden.block ? words(hidden.words) : renderReaderLine(hidden.words, tagsInPiece(inLink), options));
	}));
	return { cover: placed.cover ? drawn(placed.cover, placed.cover.alt) : '', body: covered };
}
