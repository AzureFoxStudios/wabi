import { wikiPageLink } from './wikiHelpers';
import type { ObjectRefRecord, ObjectRefKind } from './objectRefRegistry';
import { slugify } from './objectRefRegistry';
import { getServerUrl } from './serverUrl';

const KIND_NS: Record<ObjectRefKind, string> = {
	forum_post: 'f',
	wiki_page: 'w',
	gallery_work: 'g',
	place: 'm',
};

interface ShareEntity {
	kind: ObjectRefKind;
	start: number;
	end: number;
	targetId: string;
	label: string;
	displayText?: string | null;
}

/** What others read of it. A covered work goes by its number: the words of a reference are its name. */
function forOthers(record: ObjectRefRecord): { slug: string; title: string } {
	const title = record.sentAs ?? (typeof record?.title === 'string' ? record.title : '');
	return { title, slug: record.covered ? record.id : record.slug || slugify(title || record.id) };
}

/** The message a share sends: the sender's own words, if any, then the reference it links to. */
export function buildSharePayload(record: ObjectRefRecord, note = ''): { text: string; entities: ShareEntity[] } {
	const { title, slug } = forOthers(record);
	const token = `^${KIND_NS[record.kind]}/${slug} `;
	const text = note.trim() ? `${note.trim()} ${token}` : token;
	const start = text.length - token.length;
	return {
		text,
		entities: [
			{
				kind: record.kind,
				start,
				end: start + token.length - 1,
				targetId: record.id,
				label: title,
				displayText: title,
			},
		],
	};
}

export function buildShareLink(record: ObjectRefRecord, baseUrl = getServerUrl()): string {
	if (record.kind === 'wiki_page' && record.channelId) return wikiPageLink(baseUrl, record.channelId, record.id);
	const ref = `${record.kind}:${record.id}`;
	return `${baseUrl}/c/${record.channelId || ''}?ref=${encodeURIComponent(ref)}`;
}

export function buildShareRefText(record: ObjectRefRecord): string {
	return `^${KIND_NS[record.kind]}/${forOthers(record).slug}`;
}

/** Copy some words. It throws when nothing was copied, so that nobody is told it worked. */
export async function copyToClipboard(text: string): Promise<void> {
	try {
		await navigator.clipboard.writeText(text);
	} catch {
		// Pages of a server on plain http, as in a home network, get no clipboard from the browser.
		if (!copySelected(text)) throw new Error('Nothing was copied');
	}
}

/** The old way, which works there too: select the words in a field nobody sees and press Copy. */
function copySelected(text: string): boolean {
	const before = document.activeElement;
	const field = document.createElement('textarea');
	field.value = text;
	field.readOnly = true; // no keyboard comes up on a phone
	field.style.cssText = 'position:fixed;inset:0 auto auto 0;opacity:0;font-size:16px'; // smaller, and an iPhone zooms in on it
	document.body.append(field);
	try {
		field.select();
		field.setSelectionRange(0, text.length); // an iPhone selects nothing with select() alone
		return document.execCommand('copy');
	} catch {
		return false;
	} finally {
		field.remove();
		if (before instanceof HTMLElement) before.focus({ preventScroll: true });
	}
}
