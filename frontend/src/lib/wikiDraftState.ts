import { ComposerDraftMemory } from './composerDrafts';
import { composerDraftRealm } from './composerDraftState';
import { onAuthSessionCleared } from './authSession';
import { groupMembership } from './groupAccess';
import { getServerUrl } from './serverUrl';

export type WikiDraft = {
	selectedPageId: string | null;
	editMode: boolean;
	editBase?: number;
	/** The page it is filed under while editing, '' for the top level. */
	editParentId?: string;
	editSavedParentId?: string;
	editTitle: string;
	editBody: string;
	editSavedTitle: string;
	editSavedBody: string;
	showNewPage: boolean;
	newPageTitle: string;
	newPageBody: string;
	newPageParentId: string | null;
};
/** Session-only editor state, separately owned by each workspace surface. */
export const wikiDrafts = new ComposerDraftMemory<WikiDraft>(composerDraftRealm);
// Signing out of another server, in another window, leaves these alone.
onAuthSessionCleared((server) => { if (server === getServerUrl()) wikiDrafts.clear(); });
groupMembership.onContextChanged(() => { /* leave entries intact for remount */ });
groupMembership.onRevoked(({ channelId }) => wikiDrafts.remove(channelId));
