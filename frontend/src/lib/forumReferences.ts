import type { MessageEntity } from './socket-types';
import type { NavRef, OwnKind } from './pendingNav';
import type { ObjectRefRecord } from './objectRefRegistry';
import { readSpot } from './mapSpot';

/** Resolve copied object tokens only when unambiguous; never interpret code as navigation. */
export function forumReferenceEntities(text: string, resolve: (token: string) => ObjectRefRecord | null): MessageEntity[] {
 const masked = text.replace(/```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)|(`+)[\s\S]*?\1|!?\[[^\]\n]*\]\([^\)\n]*\)/g, code => ' '.repeat(code.length));
 const entities: MessageEntity[] = [];
 for (const match of masked.matchAll(/(?<![\\\w])\^([fwgm]\/[-a-zA-Z0-9_]+)/g)) {
  const record = resolve(match[1]);
  if (!record) continue;
  entities.push({ kind: record.kind, start: match.index!, end: match.index! + match[0].length, targetId: record.id, label: record.title, displayText: record.title });
 }
 return entities;
}
/** `lines=40-72` (or `lines=40`) names the part of a file a post wants people to look at. Capped so a link can't pull a whole file in. */
export const MAX_LINKED_LINES = 200;
export function loreLineRange(raw: string | null | undefined): { lines?: { start: number; end: number } } {
 const match = /^(\d{1,7})(?:-(\d{1,7}))?$/.exec((raw ?? '').trim());
 if (!match) return {};
 const start = Number(match[1]), end = Number(match[2] ?? match[1]);
 if (start < 1 || end < start) return {};
 return { lines: { start, end: Math.min(end, start + MAX_LINKED_LINES - 1) } };
}

const isId = (id: string | null | undefined): id is string => /^[a-zA-Z0-9_-]{1,128}$/.test(id ?? '');
const isWorkId = (id: string | null): id is string => /^album-[a-zA-Z0-9_-]{1,128}-item-[a-zA-Z0-9_-]{1,128}$/.test(id ?? '');

/** A day is `2026-12-31`, and one that is in the calendar. */
export function dayOf(id: string): Date | null {
 const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(id); if (!match) return null;
 const [year, month, day] = match.slice(1).map(Number), date = new Date(year, month - 1, day);
 return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day ? date : null;
}

export function wikiNavigation(q: URLSearchParams) {
 const channelId = q.get('channelId'), pageId = q.get('pageId');
 if (q.get('wabiNav') !== 'wiki_page' || !isId(channelId) || !isId(pageId)) return null;
 return {kind: 'wiki_page' as const, channelId, pageId};
}

export function galleryNavigation(q: URLSearchParams) {
 const channelId = q.get('channelId'), workId = q.get('workId');
 if (q.get('wabiNav') !== 'gallery_work' || !isId(channelId) || !isWorkId(workId)) return null;
 return {kind: 'gallery_work' as const, channelId, workId};
}

/**
 * What a copied link (`/c/<room>?ref=<kind>:<id>`, from `buildShareLink`) names. Null when it is no such
 * link, or names nothing this app could open.
 */
export function readShareLink(url: URL) {
 if (!/^\/c(?:\/|$)/.test(url.pathname)) return null;
 const ref = forumShareNavigation(url.href, url.origin);
 if (ref?.kind === 'place') return /^[a-zA-Z0-9._-]{1,128}$/.test(ref.placeId ?? '') ? {kind: ref.kind, placeId: ref.placeId} : null;
 if (ref?.kind === 'spot') return ref;
 if (ref?.kind === 'own') return isId(ref.id) && (ref.what !== 'day' || dayOf(ref.id)) ? ref : null;
 if (!ref || !('channelId' in ref) || !isId(ref.channelId)) return null;
 const {channelId} = ref;
 if (ref.kind === 'gallery_work') return isWorkId(ref.workId) ? {kind: ref.kind, channelId, workId: ref.workId} : null;
 if (ref.kind === 'forum_post') return isId(ref.postId) ? {kind: ref.kind, channelId, postId: ref.postId} : null;
 if (ref.kind === 'project_card') return isId(ref.taskId) ? {kind: ref.kind, channelId, taskId: ref.taskId} : null;
 if (ref.kind === 'wiki_page') return isId(ref.pageId) ? {kind: ref.kind, channelId, pageId: ref.pageId} : null;
 return null;
}

export function forumShareNavigation(href: string, server: string): NavRef | null {
 try {
  const base = new URL(server), url = new URL(href, base);
  if (url.origin !== base.origin) return null;
  if (url.pathname === '/' && url.searchParams.get('wabiNav') === 'wiki_page') return wikiNavigation(url.searchParams);
  if (url.pathname === '/' && url.searchParams.get('wabiNav') === 'lore_file') { const channelId = url.searchParams.get('channelId'), filePath = url.searchParams.get('path'); return channelId && filePath && !filePath.split('/').includes('..') ? {kind: 'lore_file', channelId, filePath, ...loreLineRange(url.searchParams.get('lines'))} : null; }
  const room = /^\/c(?:\/(.*))?$/.exec(url.pathname); if (!room) return null; // a place needs no room: `/c/`, or `/c`
  const ref = url.searchParams.get('ref'); if (!ref) return null;
  if (ref === 'spot') { const spot = readSpot(url); return spot && { kind: 'spot', spot }; }
  const split = ref.indexOf(':'); if (split < 1) return null;
  const kind = ref.slice(0, split), id = ref.slice(split + 1); if (!id) return null;
  const channelId = decodeURIComponent(room[1] ?? '');
  switch (kind) {
   case 'forum_post': return { kind, postId: id, channelId };
   case 'wiki_page': return { kind, pageId: id, channelId };
   case 'gallery_work': return { kind, workId: id, channelId };
   case 'project_card': return { kind, taskId: id, channelId };
   case 'place': return { kind, placeId: id };
   case 'note': case 'task': case 'event': case 'day': case 'project': case 'journal': return { kind: 'own', what: kind satisfies OwnKind, id };
   default: return null;
  }
 } catch { return null; }
}
