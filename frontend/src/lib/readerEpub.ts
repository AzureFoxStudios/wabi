/**
 * An EPUB as one page of HTML for the Reader. It is a ZIP of web pages with a list that says in
 * which order they are read. Everything happens on this device. The Reader cleans the HTML as it
 * does with any file, and nothing in a book is loaded from the internet.
 */
import type JSZip from 'jszip';

export type BookProblem = 'too_large' | 'protected' | 'damaged';
export class BookError extends Error {
	constructor(readonly problem: BookProblem, cause?: unknown) { super(`Book: ${problem}`, { cause }); }
}

export interface EpubBook { title: string; author: string; html: string; missingPictures: number }

const MAX_TEXT = 60 * 1024 * 1024;
const MAX_PICTURES = 80 * 1024 * 1024;
const MAX_FILES = 20_000;
const PICTURE_TYPE: Record<string, string> = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', bmp: 'image/bmp' };
const FONT_SCRAMBLING = ['http://www.idpf.org/2008/embedding', 'http://ns.adobe.com/pdf/enc#RC'];

/** `../Images/a%20b.png` seen from `OEBPS/Text/one.xhtml` is `OEBPS/Images/a b.png`. Empty for another site. */
export function bookPath(from: string, href: string): string {
	const clean = href.split('#')[0].split('?')[0];
	if (!clean) return from;
	if (/^[a-z][a-z0-9+.-]*:|^\/\//i.test(clean)) return '';
	const parts = clean.startsWith('/') ? [] : from.split('/').slice(0, -1);
	for (const part of clean.split('/')) {
		if (part === '..') parts.pop();
		else if (part && part !== '.') parts.push(part);
	}
	const path = parts.join('/');
	try { return decodeURIComponent(path); } catch { return path; }
}

const named = (root: Document | Element, name: string) => Array.from(root.getElementsByTagNameNS('*', name));
const parse = (text: string, type: DOMParserSupportedType) => new DOMParser().parseFromString(text, type);

export async function readEpub(data: ArrayBuffer | Blob, signal?: AbortSignal): Promise<EpubBook> {
	const { default: Zip } = await import('jszip');
	let zip: JSZip;
	try { zip = await Zip.loadAsync(data); } catch (error) { throw new BookError('damaged', error); }
	if (Object.keys(zip.files).length > MAX_FILES) throw new BookError('too_large');

	let textLeft = MAX_TEXT, picturesLeft = MAX_PICTURES;
	const lower = new Map(Object.keys(zip.files).map((name) => [name.toLowerCase(), name]));
	const entry = (path: string) => zip.file(path) ?? zip.file(lower.get(path.toLowerCase()) ?? '');
	/** The size the ZIP itself states; a small file can hold an endless one. */
	const size = (file: JSZip.JSZipObject) => (file as unknown as { _data?: { uncompressedSize?: number } })._data?.uncompressedSize ?? 0;
	async function text(path: string): Promise<string | null> {
		signal?.throwIfAborted();
		const file = entry(path);
		if (!file) return null;
		textLeft -= size(file);
		if (textLeft < 0) throw new BookError('too_large');
		return file.async('string');
	}

	const container = await text('META-INF/container.xml');
	const packagePath = container && named(parse(container, 'application/xml'), 'rootfile')[0]?.getAttribute('full-path');
	const packageText = packagePath ? await text(packagePath) : null;
	if (!packagePath || !packageText) throw new BookError('damaged');
	const locks = await text('META-INF/encryption.xml');
	if (locks && named(parse(locks, 'application/xml'), 'EncryptionMethod').some((lock) => !FONT_SCRAMBLING.includes(lock.getAttribute('Algorithm') ?? ''))) throw new BookError('protected');

	const book = parse(packageText, 'application/xml');
	const files = new Map(named(book, 'item').map((item) => [item.getAttribute('id') ?? '', { path: bookPath(packagePath, item.getAttribute('href') ?? ''), type: item.getAttribute('media-type') ?? '' }]));
	const chapters = named(book, 'itemref').flatMap((ref) => files.get(ref.getAttribute('idref') ?? '') ?? []).filter((file) => /html/.test(file.type) || /\.x?html?$/i.test(file.path));
	if (!chapters.length) throw new BookError('damaged');
	const numberOf = new Map(chapters.map((chapter, index) => [chapter.path, index + 1]));

	let missingPictures = 0;
	const pictures = new Map<string, string>();
	async function picture(path: string): Promise<string> {
		const known = pictures.get(path);
		if (known !== undefined) return known;
		signal?.throwIfAborted();
		const file = path ? entry(path) : null;
		const extension = path.slice(path.lastIndexOf('.') + 1).toLowerCase();
		let url = '';
		// An SVG drawing is shown as a picture, where nothing in it can run.
		const type = extension === 'svg' ? 'image/svg+xml' : PICTURE_TYPE[extension];
		if (file && type && size(file) <= picturesLeft) {
			picturesLeft -= size(file);
			url = `data:${type};base64,${await file.async('base64')}`;
		} else missingPictures += 1;
		pictures.set(path, url);
		return url;
	}

	const parts: string[] = [];
	for (const [index, chapter] of chapters.entries()) {
		const source = await text(chapter.path);
		if (source === null) continue;
		let page = parse(source, 'application/xhtml+xml');
		// Many books are not quite correct XML; a browser reads them all the same.
		if (named(page, 'parsererror').length) page = parse(source, 'text/html');
		const body = named(page, 'body')[0];
		if (!body) continue;
		const mark = `book-${index + 1}`;
		for (const drawing of named(body, 'svg')) {
			const inside = named(drawing, 'image')[0];
			if (!inside) continue;
			const image = page.createElementNS('http://www.w3.org/1999/xhtml', 'img');
			image.setAttribute('src', inside.getAttribute('href') ?? inside.getAttributeNS('http://www.w3.org/1999/xlink', 'href') ?? inside.getAttribute('xlink:href') ?? '');
			drawing.replaceWith(image);
		}
		for (const image of named(body, 'img')) {
			const url = await picture(bookPath(chapter.path, image.getAttribute('src') ?? ''));
			image.removeAttribute('srcset');
			if (url) image.setAttribute('src', url);
			else image.replaceWith(page.createTextNode(image.getAttribute('alt') ? ` [${image.getAttribute('alt')}] ` : ''));
		}
		for (const element of [body, ...Array.from(body.getElementsByTagName('*'))]) {
			const id = element.getAttribute('id');
			if (id) element.setAttribute('id', `${mark}-${id}`);
		}
		for (const link of named(body, 'a')) {
			const href = link.getAttribute('href');
			if (!href) continue;
			const target = numberOf.get(bookPath(chapter.path, href));
			const place = href.includes('#') ? href.slice(href.indexOf('#') + 1) : '';
			if (target) link.setAttribute('href', `#book-${target}${place ? `-${place}` : ''}`);
			else if (!/^(https?|mailto):/i.test(href)) link.removeAttribute('href');
		}
		// Written as HTML, not XML: `<p/>` would swallow what follows it.
		const html = document.implementation.createHTMLDocument('').createElement('div');
		for (const child of Array.from(body.childNodes)) html.append(html.ownerDocument.importNode(child, true));
		parts.push(`<section id="${mark}">${html.innerHTML}</section>`);
	}
	if (!parts.length) throw new BookError('damaged');
	const words = (name: string) => named(book, name)[0]?.textContent?.trim() ?? '';
	return { title: words('title'), author: words('creator'), html: parts.join('\n'), missingPictures };
}
