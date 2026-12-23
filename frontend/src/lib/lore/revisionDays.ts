import type { LoreRevision } from './revisions';
import { newestFirst, revisionTime } from './workspacePresentation';

export type RevisionDay = { key: string; label: string; rows: { revision: LoreRevision; time: string }[] };

/**
 * Revisions as a timeline: one group a day, newest first. Servers send seconds and older ones
 * milliseconds; `revisionTime` tells them apart. A revision without a usable date is left out.
 */
export function revisionDays(revisions: readonly LoreRevision[], now = new Date()): RevisionDay[] {
	const days: RevisionDay[] = [];
	for (const revision of newestFirst(revisions)) {
		const at = revisionTime(revision.timestamp);
		if (at === null) continue;
		const date = new Date(at), key = date.toDateString();
		if (days.at(-1)?.key !== key) {
			const year = date.getFullYear() === now.getFullYear() ? undefined : 'numeric';
			days.push({ key, label: date.toLocaleDateString(undefined, { month: 'long', day: 'numeric', year }), rows: [] });
		}
		days.at(-1)!.rows.push({ revision, time: date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }) });
	}
	return days;
}
