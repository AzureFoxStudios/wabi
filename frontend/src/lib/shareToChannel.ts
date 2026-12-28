import { wikiPageLink } from './wikiHelpers';
import type { ObjectRefRecord, ObjectRefKind } from './objectRefRegistry';
import { slugify } from './objectRefRegistry';
import { getServerUrl } from './serverUrl';
import { brandConfig } from './branding';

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

/** The message a share sends: the sender's own words, if any, then the reference it links to. */
export function buildSharePayload(record: ObjectRefRecord, note = ''): { text: string; entities: ShareEntity[] } {
	const title = typeof record?.title === 'string' ? record.title : '';
	const slug = record.slug || slugify(title || record.id);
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
				label: record.title,
				displayText: record.title,
			},
		],
	};
}

export function buildShareLink(record: ObjectRefRecord, baseUrl = getServerUrl() || `https://${brandConfig.domain}`): string {
	if (record.kind === 'wiki_page' && record.channelId) return wikiPageLink(baseUrl, record.channelId, record.id);
	const ref = `${record.kind}:${record.id}`;
	return `${baseUrl}/c/${record.channelId || ''}?ref=${encodeURIComponent(ref)}`;
}

export function buildShareRefText(record: ObjectRefRecord): string {
	const title = typeof record?.title === 'string' ? record.title : '';
	const slug = record.slug || slugify(title || record.id);
	return `^${KIND_NS[record.kind]}/${slug}`;
}

export async function copyToClipboard(text: string): Promise<void> {
	try {
		await navigator.clipboard.writeText(text);
	} catch {
		/* ignore */
	}
}
