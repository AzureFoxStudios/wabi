import { CLOSED, readableText } from './components/message/spoilerClick';
import type { WikiPage, WikiRevision } from './wikiStore';

export type WikiSource = {
	url: string;
	host: string;
	label: string;
	section: string;
	mentions: HTMLAnchorElement[];
};

/** Index only links people can actually use in the rendered article, so none that is still hidden. No requests,
 * previews or remote favicons. Don't let a misleading label hide the actual host. */
export function wikiSourceUrl(raw: string): URL | null {
	if (!/^https?:\/\//i.test(raw) || /[\s\\]/.test(raw)) return null;
	try {
		const url = new URL(raw);
		return url.username || url.password || !url.hostname ? null : url;
	} catch {
		return null;
	}
}

export function sourceMarkdown(label: string, raw: string): string | null {
	const url = wikiSourceUrl(raw.trim());
	if (!url) return null;
	const text = (label.trim() || url.host).replace(/[\r\n]+/g, ' ').replace(/([\\[\]])/g, '\\$1');
	return '[' + text + '](' + url.href.replace(/\(/g, '%28').replace(/\)/g, '%29') + ')';
}

export function indexWikiSources(root: HTMLElement): WikiSource[] {
	const sources = new Map<string, WikiSource>();
	let section = '';
	for (const node of root.querySelectorAll<HTMLElement>('h1,h2,h3,h4,h5,h6,a[href]')) {
		if (!(node instanceof HTMLAnchorElement)) {
			section = readableText(node).trim();
			continue;
		}
		if (node.closest(`code,pre,${CLOSED}`) || node.querySelector('img')) continue;
		const url = wikiSourceUrl(node.getAttribute('href') ?? '');
		if (!url) continue;
		let entry = sources.get(url.href);
		if (!entry) {
			const label = readableText(node).trim() || url.host;
			entry = { url: url.href, host: url.host, label, section, mentions: [] };
			sources.set(url.href, entry);
		}
		entry.mentions.push(node);
	}
	return [...sources.values()];
}

type TextVersion = Pick<WikiPage, 'body' | 'title'>;
export type WikiChange = { kind: 'added' | 'removed'; text: string; line: number };

/** Revisions are BEFORE images. The next snapshot (or the live page) is the
 * result of the edit recorded on this snapshot, even after a restore. */
export function afterWikiEdit(revision: WikiRevision, history: WikiRevision[], current: WikiPage): TextVersion {
	const index = history.findIndex(row => row.revisionId === revision.revisionId);
	return index >= 0 ? history[index + 1] ?? current : current;
}

/** A line comparison with common edges removed. Bound the LCS table and output
 * even when comparing two large, completely unrelated imported documents. */
export function wikiChanges(before: string, after: string) {
	const old = before.split('\n'), next = after.split('\n');
	let start = 0, a = old.length, b = next.length;
	while (start < a && start < b && old[start] === next[start]) start++;
	while (a > start && b > start && old[a - 1] === next[b - 1]) { a--; b--; }
	const width = b - start + 1;
	const cells = width * (a - start + 1);
	const table = cells <= 500_000 ? new Uint32Array(cells) : null;
	if (table) {
		for (let i = a - 1; i >= start; i--) {
			for (let j = b - 1; j >= start; j--) {
				const k = (i - start) * width + j - start;
				table[k] = old[i] === next[j] ? table[k + width + 1] + 1 : Math.max(table[k + width], table[k + 1]);
			}
		}
	}
	const changes: WikiChange[] = [];
	let i = start, j = start;
	while ((i < a || j < b) && changes.length < 200) {
		const k = (i - start) * width + j - start;
		if (i < a && j < b && old[i] === next[j]) { i++; j++; }
		else if (i < a && (j === b || !table || table[k + width] >= table[k + 1])) {
			changes.push({ kind: 'removed', text: old[i], line: ++i });
		} else {
			changes.push({ kind: 'added', text: next[j], line: ++j });
		}
	}
	return { changes, limited: !table || i < a || j < b };
}
