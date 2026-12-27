/** Opens a book that is already in Wabi (a sent file, a gallery document, a project file) in the Reader. */
import { get } from 'svelte/store';
import { getAuthToken } from './authSession';
import { _ } from './i18n';
import { toast } from './toast';

export async function openBook(name: string, load: () => Promise<Blob>): Promise<void> {
	const say = get(_);
	const waiting = toast(say('rti.book_opening', { values: { name } }), { timeout: 60_000 });
	try {
		const { openReaderBook } = await import('./readerWorkspace');
		const missing = await openReaderBook(await load(), name, (n) => say('rti.page_n', { values: { n } }));
		if (missing) toast(say('rti.pictures_missing', { values: { n: missing } }));
	} catch (error) {
		console.warn('[Reader] Could not open the book', (error as Error)?.cause ?? error);
		const { BookError } = await import('./readerEpub');
		toast(say(`rti.book_${error instanceof BookError ? error.problem : 'unreachable'}`, { values: { name } }), { tone: 'error' });
	} finally { waiting.dismiss(); }
}

export async function openUploadedBook(name: string, url: string): Promise<void> {
	await openBook(name, async () => {
		const response = await (await import('./fileLinks/fetchSigned')).fetchUpload(url);
		if (!response.ok) throw new Error(`HTTP ${response.status}`);
		return response.blob();
	});
}

export async function openProjectBook(channelId: string, path: string): Promise<void> {
	await openBook(path.slice(path.lastIndexOf('/') + 1), async () => {
		const { downloadLoreFile, parseLoreChannelId } = await import('./api/lore');
		const token = getAuthToken(), project = parseLoreChannelId(channelId);
		if (!token || project === null) throw new Error('Lore project unavailable');
		return downloadLoreFile(token, project, path);
	});
}
