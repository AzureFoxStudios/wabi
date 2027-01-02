/**
 * Addresses of things in Wabi, with the server in front: what a new tab opens and "Copy link" copies.
 * `pwa/deepLink.ts` reads them. An address of a file under `/uploads/` never belongs here: signed, it
 * is a key for whoever holds it.
 */
import { isPersonalWorkspace } from '$lib/business/personalWorkspace';
import type { OwnKind } from '$lib/pendingNav';
import { currentServer } from '$lib/fileLinks/uploadLinkStore';
import { buildShareLink } from '$lib/shareToChannel';
import { serverOfNewTab } from '$lib/serverUrl';
import { workspaceLink, type ArtifactKind } from '$lib/workspaces/bridge';
import type { ObjectRefRecord } from '$lib/objectRefRegistry';

function placeLink(kind: string, about: Record<string, string>, server = currentServer()): string | null {
	return server ? `${server}/?${new URLSearchParams({ wabiNav: kind, ...about })}` : null;
}

export const roomLink = (channelId: string, server?: string): string | null => placeLink('channel', { channelId }, server);
export const loreFileLink = (channelId: string, path: string): string | null => placeLink('lore_file', { channelId, path });
const inside = (channelId: string, ref: string): string | null => (currentServer() ? `${currentServer()}/c/${channelId}?ref=${encodeURIComponent(ref)}` : null);
/** A card of a project: it opens for whoever is in the room. */
export const cardLink = (channelId: string, taskId: string): string | null => inside(channelId, `project_card:${taskId}`);
/**
 * Shows an own note, or something of My Planner, in a new tab. Its address opens nowhere but in this
 * browser (ownThings.ts), so nobody is offered to copy it. What is kept belongs to the address this page
 * was opened at, whatever server is in use. There is none in the personal workspace, which belongs to no
 * server, and none on a server chosen for this tab alone: another tab would start on a different one.
 */
export function ownTab(what: OwnKind, id: string): (() => void) | undefined {
	return hereOnly(`${window.location.origin}/c/?ref=${encodeURIComponent(`${what}:${id}`)}`);
}
/** The same for a document, a spreadsheet or a presentation that is on this device. */
export const ownFileTab = (id: string, kind: ArtifactKind): (() => void) | undefined => hereOnly(workspaceLink(window.location.origin, id, kind));
function hereOnly(address: string): (() => void) | undefined {
	if (isPersonalWorkspace() || !currentServer() || serverOfNewTab() !== currentServer()) return undefined;
	return () => void window.open(address, '_blank', 'noopener');
}
/** A forum thread, a wiki page, a gallery work or a place on the map. */
export const refLink = (record: ObjectRefRecord): string | null => (currentServer() ? buildShareLink(record, currentServer()) : null);

/**
 * For a click on such a link: a plain one opens the thing here, one with the wheel, Ctrl or Shift is
 * the browser's.
 */
export function openHere(event: MouseEvent, open: () => void): void {
	if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) {
		event.stopPropagation(); // the row around it stays as it is
		return;
	}
	event.preventDefault();
	open();
}
