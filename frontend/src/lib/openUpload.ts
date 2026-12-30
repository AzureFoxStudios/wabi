/**
 * Opening a file of a community from a link, in the desktop app.
 *
 * Its address can be a key, so the file is shown in Wabi's own viewer or saved
 * on the computer, and the address goes to no other program. Only a file that a
 * server hands to anybody opens in the browser.
 */
import { linkEnd, plainUploadUrl, uploadNameOf } from './fileLinks/uploadLinks';
import { fetchUpload } from './fileLinks/fetchSigned';
import { serverOf, signedUploadUrl, uploadLinks } from './fileLinks/uploadLinkStore';
import { glanceMediaKind } from './glanceTarget';
import { MAX_NATIVE_EXPORT_BYTES } from './workspaces/fileExportCore';
import { closedToOthers } from './tunnelDoor';
import { modelPreviewKind } from './modelAttachmentPolicy';
import { getTauriPlatform } from './tauri-platform';

export type UploadViewer = 'glance' | 'model' | 'reader';
/** `failed`: the file did not come. `save_failed`: it came, and could not be kept. */
export type UploadOutcome = 'shown' | 'browser' | 'saved' | 'downloads' | 'cancelled' | 'failed' | 'save_failed';

/** The Reader is for reading, not for a log of a hundred megabytes. */
const MAX_TEXT_BYTES = 2 * 1024 * 1024;

/** Whether this address is a file of a community: one this app is signed in to, or a signed link of any. */
export function isUploadAddress(url: URL): boolean {
	if (linkEnd(url.href) !== null && /(^|\/)uploads\/[^/]+$/.test(url.pathname)) return true;
	const server = serverOf(url.href);
	return !!server && uploadNameOf(url.href.slice(server.length)) !== null;
}

/** Wabi's viewer for a file name, or null. */
export function viewerFor(name: string): UploadViewer | null {
	if (glanceMediaKind(`https://file.invalid/${encodeURIComponent(name)}`)) return 'glance';
	if (modelPreviewKind(name)) return 'model';
	return /\.(md|markdown|txt)$/i.test(name) ? 'reader' : null;
}

export type OpenUploadDeps = {
	/** The server this app is signed in to that holds the file, or null. */
	server: (url: string) => string | null;
	/** Whether that server hands the file to anybody, asked anew if it is not known yet. */
	isPublic: (server: string, url: string) => Promise<boolean>;
	/** Whether the viewers are on the screen: not before signing in, and not in a pop-out. */
	canShow: () => boolean;
	show: (viewer: UploadViewer, url: string, name: string, text: string) => Promise<void>;
	fetch: (url: string) => Promise<Response>;
	browser: (url: string) => Promise<unknown>;
	save: (name: string, blob: Blob) => Promise<UploadOutcome>;
	/** The most bytes for which `save` asks the person first. */
	most: number;
};

export type OpenUploadOptions = {
	/** `false` for what says "open outside": a viewer would lead back to itself. */
	view?: boolean;
	/** Put it on this computer, wherever else it could open. */
	save?: boolean;
	name?: string;
};

export async function openUpload(address: string, options: OpenUploadOptions = {}, deps: OpenUploadDeps = realDeps): Promise<UploadOutcome> {
	try {
		const url = plainUploadUrl(address);
		const server = deps.server(address);
		const stored = uploadNameOf(new URL(url).pathname.replace(/^.*(?=\/uploads\/)/, '')) ?? 'file';
		// A key of a community this app does not know works only as it is.
		const source = server ? url : address;
		const viewer = options.view !== false && !options.save && deps.canShow() ? viewerFor(stored) : null;
		// Text and models of a stranger's server are saved, not opened: only what is a picture or a sound shows.
		if (viewer && (server || viewer === 'glance')) {
			let text = '';
			if (viewer === 'reader') {
				const response = await deps.fetch(source);
				if (!response.ok) return 'failed';
				const blob = await response.blob();
				if (blob.size > MAX_TEXT_BYTES) return await deps.save(options.name || stored, blob);
				text = await blob.text();
			}
			await deps.show(viewer, source, options.name || stored, text);
			return 'shown';
		}
		if (server && !options.save && await deps.isPublic(server, url)) {
			await deps.browser(url);
			return 'browser';
		}
		const response = await deps.fetch(source);
		if (!response.ok) return 'failed';
		const blob = await response.blob();
		// What is too big for the save window is saved without a question: not for a stranger's server.
		if (!server && blob.size > deps.most) return 'failed';
		return await deps.save(options.name || stored, blob);
	} catch {
		// The reason can hold the address, so it is not written down.
		return 'failed';
	}
}

const realDeps: OpenUploadDeps = {
	server: serverOf,
	async isPublic(server, url) {
		// The browser is another program: the private tunnel turns it away.
		if (closedToOthers(url)) return false;
		const link = await signedUploadUrl(url);
		return linkEnd(link) === null && ['open', 'old'].includes(uploadLinks.mode(server));
	},
	canShow: () => document.querySelector('.app-container') !== null,
	async show(viewer, url, name, text) {
		if (viewer === 'glance') (await import('./glance')).openWebsiteGlance(url, name);
		else if (viewer === 'model') (await import('./modelOpenActions')).openModelAssetAt({ src: url, fileName: name, source: 'chat' }, { kind: 'workspace' });
		else (await import('./readerWorkspace')).openReaderDocument(name, text, /\.txt$/i.test(name) ? 'text' : 'markdown', 'chat', undefined, undefined, { remoteMedia: false });
	},
	fetch: (url) => fetchUpload(url),
	async browser(url) {
		const { invoke } = await import('@tauri-apps/api/core');
		return invoke('open_external_url', { url });
	},
	async save(name, blob) {
		const { saveToComputer } = await import('./workspaces/fileExport');
		const phase = await saveToComputer(name, blob).catch(() => 'error' as const);
		return phase === 'saved' || phase === 'cancelled' ? phase : phase === 'download-requested' ? 'downloads' : 'save_failed';
	},
	// Android's share sheet always asks.
	most: getTauriPlatform() === 'android' ? Infinity : MAX_NATIVE_EXPORT_BYTES
};

/** Open a file and say how it went, where the screen does not show it by itself. */
export async function openUploadAndTell(address: string, options: OpenUploadOptions = {}): Promise<void> {
	const outcome = await openUpload(address, options);
	if (outcome === 'shown' || outcome === 'browser' || outcome === 'cancelled') return;
	const [{ toast }, { _ }, { get }] = await Promise.all([import('./toast'), import('./i18n'), import('svelte/store')]);
	const words = outcome !== 'save_failed' ? `outside_link.file_${outcome}` : getTauriPlatform() === 'android' ? 'phone_share.failed' : 'outside_link.save_failed';
	toast(get(_)(words), outcome === 'failed' || outcome === 'save_failed' ? { tone: 'error' } : {});
}
