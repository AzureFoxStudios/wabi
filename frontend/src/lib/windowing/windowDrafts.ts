/**
 * What is being typed in a window of its own (desktop window or pop-up) and not sent. Drafts live in
 * the memory of one window, so it goes along to the main window when the panel is put back there, and
 * closing the window asks first. Only ever sent to the window this one was opened from.
 */
import { upAlready, type Up } from '$lib/components/chat/upAlready';
import { composerDraftRealm, composerDrafts, ownWords, type ComposerDraft } from '$lib/composerDraftState';
import type { ComposerDraftMemory } from '$lib/composerDrafts';
import { keepDraftsNow } from '$lib/draftShelf';
import { forumDrafts, type ForumDraft } from '$lib/forumDraftState';
import { insideRoom } from '$lib/historyRuns';
import { reconcileMessageEntities } from '$lib/placeRegistry';
import { wikiDrafts, type WikiDraft } from '$lib/wikiDraftState';

interface Kind<T> {
	memory: ComposerDraftMemory<T>;
	/** Something that would be missed. */
	typed: (draft: T) => boolean;
	/** `came` behind what is `here`; null when there is no way to keep both. */
	join: (here: T, came: T) => T | null;
}

const text = (...parts: string[]): string => parts.filter((part) => part.trim()).join('\n\n');
/** Both windows can have begun with the same words: what is in the other one already is not said twice. */
const oneOfBoth = (here: string, came: string): string | null => (here.includes(came.trim()) ? here : came.includes(here.trim()) ? came : null);

const chat: Kind<ComposerDraft> = {
	memory: composerDrafts,
	typed: (draft) => Boolean(draft.files.length || draft.gifCaption.trim() || (draft.text.trim() && draft.text !== draft.editing?.text)),
	join: (here, came) => {
		const joined = text(here.text, came.text);
		// One message has one album: the one chosen here, or else the one chosen there.
		const { createAlbum, albumName, album } = here.createAlbum ? here : came;
		return {
			...here, text: joined, gifCaption: oneOfBoth(here.gifCaption, came.gifCaption) ?? `${here.gifCaption} ${came.gifCaption}`,
			entities: [...here.entities, ...reconcileMessageEntities(came.text, joined, came.entities)],
			files: [...here.files, ...came.files], spoiler: here.spoiler || came.spoiler, reply: here.reply ?? came.reply,
			createAlbum, albumName, album
		};
	}
};
const forum: Kind<ForumDraft> = {
	memory: forumDrafts,
	typed: (draft) => Boolean(draft.files.length || draft.title.trim() || draft.body.trim()),
	join: (here, came) => {
		const title = oneOfBoth(here.title, came.title), body = oneOfBoth(here.body, came.body);
		return {
			...here, title: title ?? here.title, body: title === null ? text(here.body, came.title, came.body) : body ?? text(here.body, came.body),
			files: [...here.files, ...came.files], uploaded: [...here.uploaded, ...came.uploaded]
		};
	}
};
const wiki: Kind<WikiDraft> = {
	memory: wikiDrafts,
	typed: (draft) => (draft.editMode && (draft.editTitle !== draft.editSavedTitle || draft.editBody !== draft.editSavedBody || (draft.editParentId ?? '') !== (draft.editSavedParentId ?? '')))
		|| (draft.showNewPage && Boolean(draft.newPageTitle.trim() || draft.newPageBody.trim())),
	// Two pages being written: neither goes into the other.
	join: () => null
};
const kinds = { chat, forum, wiki } as const;
type KindName = keyof typeof kinds;

export interface WindowDrafts {
	/** Whose they are: the main window may belong to another account by now. */
	realm: string;
	/** `up`: what the server has already of the files of a message, in their order. */
	drafts: Array<{ kind: KindName; channel: string; surface: string; draft: unknown; up?: (Up | undefined)[] }>;
	/** Chosen files that cannot go along: messages between desktop windows are text. */
	filesLeft: number;
}

function typedHere(): WindowDrafts['drafts'] {
	return (Object.keys(kinds) as KindName[]).flatMap((kind) => {
		const { memory, typed } = kinds[kind] as Kind<unknown>;
		return memory.all().filter(({ value }) => typed(value)).map(({ channel, surface, value }) => ({ kind, channel, surface, draft: value }));
	});
}

export const hasUnsent = (): boolean => typedHere().length > 0;

/** What goes along to the main window, or null when nothing is typed here. */
export function draftsToMove(textOnly: boolean): WindowDrafts | null {
	// On the device too, so that the other window finds there what it gets here and not an older one.
	keepDraftsNow();
	const realm = composerDraftRealm();
	// A visit to a live room ends with this window, and with it what was being answered or changed there.
	const drafts = typedHere().flatMap((one) => {
		if (one.kind !== 'chat' || !insideRoom(one.channel)) return [one];
		const draft = ownWords(one.draft as ComposerDraft);
		return chat.typed(draft) ? [{ ...one, draft }] : [];
	});
	if (!realm || !drafts.length) return null;
	if (!textOnly) return { realm, drafts: drafts.map((one) => (one.kind === 'chat' ? { ...one, up: (one.draft as ComposerDraft).files.map((file) => upAlready.get(file)) } : one)), filesLeft: 0 };
	let filesLeft = 0;
	return {
		realm,
		drafts: drafts.map((one) => {
			const draft = one.draft as Partial<ForumDraft>;
			filesLeft += draft.files?.length ?? 0;
			return { ...one, draft: { ...draft, ...(draft.files ? { files: [] } : {}), ...(draft.uploaded ? { uploaded: [] } : {}) } };
		}),
		filesLeft
	};
}

/** Put what was typed in another window where it is typed here. False when something had to stay there; then all of it did. */
export function takeDrafts({ realm, drafts }: WindowDrafts): boolean {
	if (realm !== composerDraftRealm()) return false;
	for (const { draft, up } of drafts) up?.forEach((known, at) => { if (known) upAlready.set((draft as ComposerDraft).files[at], known); });
	const moves = drafts.map(({ kind, channel, surface, draft }) => {
		const { memory, typed, join } = kinds[kind] as Kind<unknown>;
		return { memory, channel, surface, put: (here: unknown) => (here !== undefined && typed(here) ? join(here, draft) : draft) };
	});
	const fits = ({ memory, channel, surface, put }: (typeof moves)[number]): boolean =>
		put(memory.all().find((one) => one.channel === channel && one.surface === surface)?.value) !== null;
	return moves.every(fits) && moves.map(({ memory, channel, surface, put }) => memory.bring(channel, surface, put)).every(Boolean);
}
