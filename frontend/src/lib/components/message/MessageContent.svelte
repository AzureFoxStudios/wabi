<script lang="ts">
	import { measureTogether } from './measureTogether';
	import { shownUrl } from '$lib/fileLinks/uploadLinkStore';
	import { unreadableDetail } from '$lib/e2eeUnreadable';
	import { parseMessage } from '$lib/markdown';
	import { flowMaps } from '$lib/flow/show';
	import { pollCards } from '$lib/polls/show';
	import { canReactToMessages } from '$lib/messagePermissions';
	import { emojis } from '$lib/emoji-store';
	import { isSticker, largeEmotes } from '$lib/emoteSize';
	import { bundledSticker, namesPicture } from '$lib/stickers/catalog';
	import { _, currentLocale } from '$lib/i18n';
	import { translatorLanguageName } from './translatorLanguageName';
	import type { Channel, FileAttachment, Message } from '$lib/socket';
	import StickerPlayer from './StickerPlayer.svelte';
	import MessageFileContent from './MessageFileContent.svelte';
	import MediaCover from './MediaCover.svelte';
	import { photoBox } from './photoSpace';
	import MessageLinkEmbeds from './MessageLinkEmbeds.svelte';
	import LongMessagePreview from './LongMessagePreview.svelte';
	import AnnouncementPost from './AnnouncementPost.svelte';
	import { postPictures, postWords } from '$lib/posts/openPost';
	import { shouldPromoteLongMessage } from './longMessagePreview';
	import {
		albumCardWords,
		formatDirectionsExpiry,
		getDirectionsMeta,
		hasOwnCover,
		attachmentCover,
		filesOf,
		filesToAskFor,
		isLocalDirectionsMessage,
		parseAlbumAnnouncement,
		parseRoleGateText
	} from './messageItemUtils';
	import { activeServerSpoilAll, activeServerUnspoilAll } from '$lib/serverSettings';
	import { coverOfAll, isCovered } from '$lib/spoilers';
	import { pressCover } from './spoilerClick';
	import { countPieces, coveredHtml, coveredText, coverName, coversIn, dressCovers, holdPictures, holdPieces, pieceKey, plainHtml, shownWords, typedCover } from '$lib/hiddenWords';
	import { pickedAfter, type FilteredPiece } from '$lib/chatEnhancements';
	import {
		deletedAlbumNames,
		isAlbumDeletedByNameSet
	} from '$lib/albumLifecycle';
	import { parseCodeReferences } from '$lib/codeReferences';
	import UnfurlCard from '$lib/components/UnfurlCard.svelte';
	import SteamJoinButton from '$lib/components/plugins/SteamJoinButton.svelte';
	import type { MessageEntity } from '$lib/socket';
	import { currentUser } from '$lib/presenceIdentity';
	import LoreChatCitation from '$lib/components/lore/LoreChatCitation.svelte';
	import RemoteMediaGate from './RemoteMediaGate.svelte';
	import { albumsHint, keepReasonFor } from '$lib/privacy/contentEgress';
	import { serverReadableActionBlock } from './messageListGuards';
	import { isWabiServerMediaUrl, remoteAttachmentUrls } from '$lib/privacy/remoteMedia';
	import { e2eeStatusRevision, roomContentKeepReason } from '$lib/dm/dmE2eeState';
	import { isE2eeEnvelopeText } from '$lib/e2eeEnvelope';

	export let message: Message;
	export let messageText: string;
	/** What the word filter covered in `messageText`: the names that were picked in the message stand elsewhere then. */
	export let filtered: FilteredPiece[] = [];
	$: picked = filtered.length ? pickedAfter(message.entities ?? [], filtered) : message.entities ?? [];
	let unreadableOpen = false;
	export let albumAnnouncementUploadName: string | null;
	export let translatedText: string | undefined;
	export let translationLoading: boolean;
	export let translationSourceLang: string | undefined = undefined;
	export let translationError: string | undefined = undefined;

	// Translator Assist, X-style: a translation replaces the body in place, with a quiet
	// "Translated from … · Show original" line. Only one copy shows at a time. The toggle is local
	// view state; the stored message, reply, edit and copy keep using the original text.
	let showOriginal = false;
	let lastTranslatedText: string | undefined;
	$: if (translatedText !== lastTranslatedText) {
		lastTranslatedText = translatedText;
		showOriginal = false;
	}
	$: hasTranslation = Boolean(translatedText);
	$: showTranslation = hasTranslation && !showOriginal;
	$: translationLanguage = translatorLanguageName(translationSourceLang, $currentLocale);
	export let gifCaptionStyleClass: string;
	// Plain settings snapshot from parent (unwrapped store value) — NOT a store.
	// Never auto-subscribe this prop or Svelte will throw.
	export let displayEnhancementSettingsStore: any;
	export let currentChannel: string;
	export let channels: Channel[];
	export let onOpenMapPanel: (placeId: string, options: any) => void;
	export let onOpenFullMapTab: (placeId: string, options: any) => void;
	export let onOpenPreferredMapSurface: (placeId: string, options: any) => void;
	export let onOpenDirectionsExternal: (url?: string) => void;

	// Spoiler layering (most specific wins, except server unspoil overrides all):
	//   1. message.isSpoiler          (manual, per message)
	//   2. channel.forceSpoiler       (per channel)
	//   3. activeServerSpoilAll       (per server, local)
	//   4. spoilerAllMessagesEnabled  (global, device-wide, local)
	// A server "unspoil all" override forces everything visible.
	$: effectiveSpoiler = $activeServerUnspoilAll
		? false
		: (message.isSpoiler ||
				(channels.find((ch) => ch.id === currentChannel)?.forceSpoiler ?? false) ||
				$activeServerSpoilAll ||
				Boolean(displayEnhancementSettingsStore?.spoilerAllMessagesEnabled));
	export let onHandleAlbumActivate: (meta: any, hasFiles: boolean, message?: Message) => void;
	export let onTriggerAlbumUpload: (meta: any, message?: Message) => void;
	export let onOpenAlbumPanel: () => void;
	export let onOpenAlbumPreview: (message: Message, fileAttachment: FileAttachment) => void;
	export let onEnlargeImage: (url: string, gallery?: string[]) => void;
	export let onEnlargeVideo: (url: string) => void;
	export let onImageContextMenu: (event: MouseEvent, message: Message) => void;
	export let onDownloadAttachment: (fileUrl: string, fileName: string, encryption?: any) => void;
	export let onHandleMarkdownContentClick: (event: MouseEvent) => void;
	export let LinkPreviewComponent: any;
	export let ensureLinkPreviewLoaded: () => void;
	export let onHandleAlbumAnnouncementKeydown: (event: KeyboardEvent, meta: any, hasFiles: boolean, message?: Message) => void;

	// Content kept on the device (privacy/contentEgress.ts), derived here from the message and the
	// room rather than handed down, so no parent can switch it off: nothing loads from another host
	// without a click, no link previews, and no server-readable album actions.
	$: roomKeep = roomContentKeepReason(
		currentChannel,
		channels.find((channel) => channel.id === currentChannel)?.type ?? null,
		$e2eeStatusRevision
	);
	$: keepReason = keepReasonFor(message, roomKeep);
	$: contentOnDevice = keepReason !== null;
	$: drawing = { remoteImages: !contentOnDevice && !message.plainLinks, reader: $currentUser?.username };
	// A flow map can be sent on from the map itself: the same rule as Forward.
	$: mapKept = serverReadableActionBlock('forward', message, roomKeep);
	$: pollVote = canReactToMessages($currentUser, channels.find((channel) => channel.id === currentChannel));
	$: pollPlace = { channelId: currentChannel, messageId: message.id, clientMessageId: message.clientMessageId ?? '', authorId: message.userId, canVote: pollVote };
	// The same URLs MessageFileContent renders (resolveAttachmentUrl), so the gate decides on
	// exactly what would load.
	// A covered one waits behind its own plate: the gate would print its address.
	$: remoteAttachments = contentOnDevice ? remoteAttachmentUrls(filesToAskFor(message, albumAnnouncement !== null,
		(file) => hasOwnCover(file, true) && $isCovered(attachmentCover(message.id, file), effectiveSpoiler))) : [];

	$: albumAnnouncement = parseAlbumAnnouncement(message.text);
	// Received but not decrypted yet (messageStore hydrates it in the background).
	$: opening = isE2eeEnvelopeText(message.text);
	// A deleted album must never show "Empty album" / "Add Media" — the empty
	// state only applies while the album genuinely exists and has no files.
	$: albumAnnouncementDeleted = albumAnnouncement
		? isAlbumDeletedByNameSet($deletedAlbumNames, albumAnnouncement.name)
		: false;
	$: albumUploading = albumAnnouncement !== null && albumAnnouncementUploadName === albumAnnouncement.name;
	$: albumWords = albumCardWords($_, { deleted: albumAnnouncementDeleted, uploading: albumUploading, count: 0 });

	// An edit changes the words and not the type: after one, the words are what the message says.
	$: named = namesPicture(messageText ?? '', message.emojiName ?? '');
	$: sentAsEmote = message.type === 'emoji' && Boolean(message.emojiUrl) && (!messageText?.trim() || named !== null);
	$: sticker = sentAsEmote && (named === 'sticker' || Boolean(bundledSticker(message.emojiName, message.emojiUrl)) || isSticker(message.emojiName ?? '', $emojis));

	// Hidden until this person opens it. Then the message is open, with what hangs below it and with
	// its quotes (messageQuote.ts). Pictures, films and stickers have a cover of their own.
	$: covered = $isCovered(message, effectiveSpoiler);
	$: cover = covered
		? { 'data-spoiler': 'true', 'data-covers': coverOfAll(message), 'data-word': $_('gallery.spoiler'), role: 'button', tabindex: 0, title: $_('gallery.show_spoiler'), 'aria-label': $_('gallery.show_spoiler') }
		: {};
	// A picture that is a message is drawn, and loaded, only once it is open.
	$: gifCover = `${message.id}/gif`;
	$: gifCovered = $isCovered(gifCover, effectiveSpoiler);
	$: emoteCover = `${message.id}/emote`;
	$: emoteCovered = $isCovered(emoteCover, effectiveSpoiler);
	$: openedClass = effectiveSpoiler ? 'spoiler revealed' : '';
	// Any other file says its name and a card what it is about, so the cover takes their place.
	$: coveredWhole = covered && (albumAnnouncement !== null || message.type === 'role_gate'
		|| (message.type === 'file' && !filesOf(message).every((file) => hasOwnCover(file, contentOnDevice))));

	// Words between ||marks|| open piece by piece (hiddenWords.ts). A message that its writer or its
	// room covers as a whole opens whole: one press, not two.
	$: allShown = $activeServerUnspoilAll || (Boolean(message.isSpoiler || currentChannelRecord?.forceSpoiler) && !covered);
	$: covers = messageText?.includes('||') ? coverName(message.id, messageText) : '';
	$: pieceCovered = (piece: number, name = covers) => $isCovered(pieceKey(name, piece), true);
	$: dressed = (html: string, name = covers) => dressCovers(html, name, (piece) =>
		allShown ? 'shown' : covered ? 'covered' : pieceCovered(piece, name) ? 'closed' : 'open', $_('gallery.show_spoiler'));
	// Under the cover of the whole message no picture is loaded either, hidden on its own or not.
	$: dress = (html: string, name = covers) => (covered ? holdPictures(dressed(html, name)) : dressed(html, name));
	// What is still covered has nothing below the message either: no card of a link, a page or a game.
	$: hides = !allShown && messageText.includes('||');
	$: drawnCovers = hides && !isLongReaderMessage && !asPost ? coversIn(parseMessage(messageText, picked, drawing)) : 0;
	// Where the covers are not the pieces of the words one by one, none counts as open.
	$: pieceOpen = (piece: number, count: number) => count === drawnCovers && !pieceCovered(piece);
	$: coverTyped = !allShown && typedCover(messageText) !== null;
	$: readable = coverTyped ? { text: '', entities: [] } : hides ? shownWords(messageText, picked, pieceOpen) : { text: messageText, entities: picked };
	// A translation has covers of its own: another language may say it in another order, so an open piece of the
	// message opens none of them, and neither does one of an earlier translation. Where it lost the marks, or has
	// more of them, one cover lies over all of it. With everything open in the message, nothing is hidden here.
	$: pieces = showTranslation && messageText.includes('||') ? countPieces(messageText, picked) : 0;
	// With a cover that was typed as a tag nobody can say which of its words that one held.
	$: coversWords = pieces > 0 || (showTranslation && coverTyped);
	$: readAll = allShown || (!coverTyped && drawnCovers === pieces && !Array.from({ length: pieces }).some((_piece, piece) => pieceCovered(piece)));
	$: openTranslation = !coversWords ? '' : plainHtml(shownWords(translatedText ?? '', [], () => true).text);
	$: translationCovers = !coversWords ? '' : coverName(`${message.id}/translation`, translatedText ?? '');
	$: translation = !coversWords ? plainHtml(translatedText ?? '')
		: readAll ? openTranslation
		: !coverTyped && countPieces(translatedText ?? '') === pieces ? dress(coveredText(translatedText ?? ''), translationCovers)
		: dress(coveredHtml(openTranslation), `${translationCovers}/all`);

	// The name of an album and the words of a role gate stand on a card, each piece under the cover it has in the message.
	$: albumTitle = albumAnnouncement ? dress(coveredText(albumAnnouncement.name)) : '';
	$: gate = message.type === 'role_gate' ? gateWords(messageText, dress) : null;
	function gateWords(text: string, draw: (html: string) => string): string[] {
		const { held, whole } = holdPieces(text);
		const { title, description } = parseRoleGateText(held);
		// Drawn in one go, so that the covers keep their numbers. No words hold a tag.
		return draw([title, description].map((part) => coveredText(whole(part))).join('<hr>')).split('<hr>');
	}

	const OBJECT_ENTITY_KINDS = new Set(['forum_post', 'wiki_page', 'gallery_work', 'place']);

	$: firstObjectEntity = findFirstObjectEntity(readable.entities);
	$: currentChannelRecord = channels.find((channel) => channel.id === currentChannel);
	$: chatCitations = readable.text.includes('^c/') ? parseCodeReferences(readable.text, channels, currentChannel ?? '') : [];
	// The Reader and the card of an announcement show pictures from elsewhere. With plain links it stays words.
	$: isLongReaderMessage = !message.plainLinks && shouldPromoteLongMessage(message.type, messageText);
	$: longMessageContextLabel = currentChannelRecord?.name ? `#${currentChannelRecord.name}` : $_('places.chat');

	// An announcement room shows a post with pictures, or a long one, as a card (§7.19). What is under a
	// spoiler, kept on the device or translated stays an ordinary message, and so does any other file.
	$: announced = (currentChannelRecord?.type as string | undefined) === 'announcement' && !effectiveSpoiler && !contentOnDevice && !opening && !message.e2eeUnreadable && !albumAnnouncement;
	$: announcedPictures = announced && (message.type === 'file' || isLongReaderMessage) ? postPictures(message) : null;
	$: asPost = announcedPictures !== null && (announcedPictures.length > 0 || isLongReaderMessage);
	$: isAnnouncementPost = asPost && !showTranslation;

	// Long bodies (§7.18): a message taller than 22rem is clamped behind a quiet "Show more" on the
	// wrapper, so the text itself is never a scroll container.
	let textCollapsible = false;
	let textExpanded = false;
	function measureLongText(node: HTMLElement) {
		if (typeof ResizeObserver === 'undefined') return {};
		const measure = () => {
			const body = node.firstElementChild as HTMLElement | null;
			if (!body) return;
			const root = getComputedStyle(document.documentElement);
			const scale = Number.parseFloat(root.getPropertyValue('--w-fs')) || 1;
			// A table is looked over at one glance, so it gets twice the room before it folds.
			// A flow map is for looking at whole, and its player has its own way to open big. Not when it is only its lines.
			if (body.querySelector('.flow-place') && !body.querySelector('.flow-raw, pre.language-flow:not([style*="none"])')) { textCollapsible = false; return; }
			if (body.querySelector('.poll-place, .poll')) { textCollapsible = false; return; }
			const limit = (body.querySelector('.md-table') ? 44 : 22) * (Number.parseFloat(root.fontSize) || 16) * scale;
			textCollapsible = body.scrollHeight > limit + 1;
		};
		const observer = new ResizeObserver(measure);
		const body = node.firstElementChild;
		if (body) observer.observe(body);
		measureTogether(() => { if (node.isConnected) measure(); });
		return { destroy: () => observer.disconnect() };
	}

	function findFirstObjectEntity(entities: MessageEntity[]): MessageEntity | null {
		for (const e of entities) {
			if (OBJECT_ENTITY_KINDS.has(e.kind)) return e;
		}
		return null;
	}
</script>

<div class="message-content">
	{#if chatCitations.length > 0 && !covered}
		<div class="chat-citation-list" aria-label={$_('message_content.code_citations')}>
			{#each chatCitations as citation (`${citation.channelId}:${citation.path}:${citation.startLine ?? ''}-${citation.endLine ?? ''}`)}
				<LoreChatCitation path={citation.path} startLine={citation.startLine} endLine={citation.endLine} channelId={citation.channelId} />
			{/each}
		</div>
	{/if}
	{#if opening}
		<!-- Skeleton lines while the message decrypts (design contract §7.16): never the envelope. -->
		<span class="message-opening" role="status" data-e2ee-opening="true">
			<span class="sr-only">{$_('messages.opening_encrypted')}</span>
			<span class="w-skel" aria-hidden="true"></span>
			<span class="w-skel" aria-hidden="true"></span>
		</span>
	{:else if message.e2eeUnreadable}
		<p class="unreadable-row">
			<span>{messageText}</span>
			<button type="button" class="unreadable-row__more" aria-expanded={unreadableOpen}
				on:click|stopPropagation={() => (unreadableOpen = !unreadableOpen)}>{unreadableOpen ? $_('messages.show_less') : $_('messages.show_more')}</button>
		</p>
		{#if unreadableOpen}<p class="unreadable-row__detail">{unreadableDetail(message.e2eeUnreadable)}</p>{/if}
	{:else if coveredWhole}
		<button type="button" class="message-cover spoiler" {...cover}>{$_('gallery.spoiler')}</button>
	{:else if isLocalDirectionsMessage(message)}
		{@const directions = getDirectionsMeta(message)}
		{#if directions}
			<div class="directions-card">
				<div class="directions-card-head">
					<div class="directions-card-copy">
						<div class="directions-card-kicker">{$_('message_content.local_directions')}</div>
						<div class="directions-card-title">{directions.placeLabel}</div>
					</div>
					<div class="directions-card-expiry">{formatDirectionsExpiry(directions.expiresAt)}</div>
				</div>
				<div class="directions-card-details">
					<div class="directions-detail-row">
						<span class="directions-detail-label">{$_('message_content.place_label')}</span>
						<span class="directions-detail-value">{directions.placeLabel}</span>
					</div>
					{#if directions.poiLabel}
						<div class="directions-detail-row">
							<span class="directions-detail-label">{$_('message_content.poi_label')}</span>
							<span class="directions-detail-value">{directions.poiLabel}</span>
						</div>
					{/if}
					{#if directions.layerLabel}
						<div class="directions-detail-row">
							<span class="directions-detail-label">{$_('message_content.layer_label')}</span>
							<span class="directions-detail-value">{directions.layerLabel}</span>
						</div>
					{/if}
					{#if directions.building}
						<div class="directions-detail-row">
							<span class="directions-detail-label">{$_('message_content.building_label')}</span>
							<span class="directions-detail-value">{directions.building}</span>
						</div>
					{/if}
					{#if directions.floor}
						<div class="directions-detail-row">
							<span class="directions-detail-label">{$_('message_content.floor_label')}</span>
							<span class="directions-detail-value">{directions.floor}</span>
						</div>
					{/if}
					{#if directions.coordinates}
						<div class="directions-detail-row">
							<span class="directions-detail-label">{$_('message_content.coordinates_label')}</span>
							<span class="directions-detail-value">{directions.coordinates}</span>
						</div>
					{/if}
					{#if directions.originCoordinates}
						<div class="directions-detail-row">
							<span class="directions-detail-label">{$_('message_content.from_label')}</span>
							<span class="directions-detail-value">{directions.originCoordinates}</span>
						</div>
					{/if}
				</div>
				<div class="directions-card-actions">
					<button
						type="button"
						class="directions-card-btn"
						on:click={() =>
							onOpenMapPanel(directions.placeId, {
								layerId: directions.layerId || null,
								poiId: directions.poiId || null
							})}
					>
						{$_('message_content.mini_map')}
					</button>
					<button
						type="button"
						class="directions-card-btn primary"
						on:click={() =>
							onOpenFullMapTab(directions.placeId, {
								layerId: directions.layerId || null,
								poiId: directions.poiId || null
							})}
					>
						{$_('message_content.full_map')}
					</button>
					<button
						type="button"
						class="directions-card-btn"
						on:click={() =>
							onOpenPreferredMapSurface(directions.placeId, {
								layerId: directions.layerId || null,
								poiId: directions.poiId || null
							})}
					>
						{$_('message_content.smart_open')}
					</button>
					{#if directions.externalUrl}
						<button
							type="button"
							class="directions-card-btn"
							on:click={() => onOpenDirectionsExternal(directions.externalUrl)}
						>
							{directions.externalLabel || $_('message_content.open_osm')}
						</button>
					{/if}
				</div>
			</div>
		{/if}
	{:else if albumAnnouncement && (!message.files || message.files.length === 0)}
		<div
			class="album-message-card album-message-card--actionable album-message-card--empty"
			class:album-message-card--deleted={albumAnnouncementDeleted}
			class:is-uploading={!albumAnnouncementDeleted && albumUploading}
			role={albumAnnouncementDeleted || contentOnDevice ? undefined : 'button'}
			tabindex={albumAnnouncementDeleted || contentOnDevice ? undefined : 0}
			aria-disabled={albumAnnouncementDeleted || albumUploading}
			on:click={() => {
				if (!albumAnnouncementDeleted && !contentOnDevice) onHandleAlbumActivate(albumAnnouncement, false, message);
			}}
			on:keydown={(event) => {
				if (!albumAnnouncementDeleted && !contentOnDevice) onHandleAlbumAnnouncementKeydown(event, albumAnnouncement, false, message);
			}}
		>
			<div class="album-message-main">
				<div class="album-message-head">
					<div class="album-message-copy">
						<div class="album-message-kicker">{$_('message_content.shared_album')}</div>
						<!-- svelte-ignore a11y-no-static-element-interactions -->
						<div class="album-message-title" on:keydown={pressCover}>{@html albumTitle}</div>
					</div>
					<span class="album-message-count">{albumWords.state}</span>
				</div>
				{#if !keepReason}
					<div class="album-message-empty">
						{albumWords.help}
					</div>
				{/if}
			</div>
			{#if albumAnnouncementDeleted}
				<div class="album-message-actions">
					<span class="album-message-deleted-note">{$_('message_content.album_deleted_note')}</span>
				</div>
			{:else if keepReason}
				<div class="album-message-actions">
					<span class="album-message-deleted-note">{albumsHint(keepReason)}</span>
				</div>
			{:else}
				<div class="album-message-actions">
					<button
						type="button"
						class="album-message-btn"
						disabled={albumUploading}
						on:click|stopPropagation={() => onTriggerAlbumUpload(albumAnnouncement, message)}
					>
						{albumUploading ? $_('message_content.uploading_ellipsis') : $_('message_content.album_add_media')}
					</button>
					<button type="button" class="album-message-btn primary" on:click|stopPropagation={onOpenAlbumPanel}>
						{$_('message_content.open_albums')}
					</button>
				</div>
			{/if}
		</div>
	{:else if gate}
		<!-- svelte-ignore a11y-no-static-element-interactions -->
		<div class="role-gate-card" on:keydown={pressCover}>
			<div class="role-gate-label">{$_('messages.role_gate.title')}</div>
			<div class="role-gate-title">{@html gate[0]}</div>
			{#if gate[1]}
				<div class="role-gate-description">{@html gate[1]}</div>
			{/if}
			<div class="role-gate-hint">{$_('messages.role_gate.hint')}</div>
		</div>
	{:else if message.type === 'gif' && message.gifUrl}
		<div class="gif-message-block">
			{#if gifCovered}
				<MediaCover covers={gifCover} width={photoBox('').width} ratio={photoBox('')['aspect-ratio']} />
			{:else if contentOnDevice && !isWabiServerMediaUrl(message.gifUrl)}
				<RemoteMediaGate url={message.gifUrl}>
					<img src={shownUrl(message.gifUrl)} alt="GIF" class="gif {openedClass}" data-covers={effectiveSpoiler ? gifCover : undefined} data-spoiler={effectiveSpoiler ? 'true' : 'false'} decoding="async" referrerpolicy="no-referrer" />
				</RemoteMediaGate>
			{:else}
				<img src={shownUrl(message.gifUrl)} alt="GIF" class="gif {openedClass}" data-covers={effectiveSpoiler ? gifCover : undefined} data-spoiler={effectiveSpoiler ? 'true' : 'false'} loading="lazy" decoding="async" />
			{/if}
				{#if messageText}
					<!-- svelte-ignore a11y-no-static-element-interactions -->
					<div
					class="markdown-content gif-caption {gifCaptionStyleClass}"
					class:spoiler={covered}
					{...cover}
					on:click={onHandleMarkdownContentClick}
					on:keydown={pressCover}
				>
			{#if showTranslation}<span class="translated-text">{@html translation}</span>{:else}{@html dress(parseMessage(messageText, picked, drawing))}{/if}
		</div>
			{/if}
		</div>
	{:else if isAnnouncementPost && announcedPictures}
		<AnnouncementPost
			{message}
			text={postWords(message, messageText ?? '')}
			{picked}
			pictures={announcedPictures}
			room={{ id: currentChannel, label: longMessageContextLabel, kind: currentChannelRecord?.type }}
			canVote={pollVote}
			onEnlarge={onEnlargeImage}
			onPictureMenu={onImageContextMenu}
			onWordsClick={onHandleMarkdownContentClick}
		/>
	{:else if message.type === 'file'}
		{#if remoteAttachments.length > 0}
			<!-- Kept content: an attachment on another host loads only after the member's click. -->
			<RemoteMediaGate url={remoteAttachments}>
				<MessageFileContent
					{message}
					currentChannel={currentChannel}
					forceSpoiler={effectiveSpoiler}
					{albumAnnouncement}
					{albumTitle}
					{albumAnnouncementUploadName}
					{onHandleAlbumActivate}
					{onHandleAlbumAnnouncementKeydown}
					{onTriggerAlbumUpload}
					{onOpenAlbumPanel}
					{onOpenAlbumPreview}
					{onEnlargeImage}
					{onEnlargeVideo}
					{onDownloadAttachment}
					{onImageContextMenu}
					{keepReason}
				/>
			</RemoteMediaGate>
		{:else}
			<MessageFileContent
			{message}
			currentChannel={currentChannel}
			forceSpoiler={effectiveSpoiler}
			{albumAnnouncement}
			{albumTitle}
			{albumAnnouncementUploadName}
			{onHandleAlbumActivate}
			{onHandleAlbumAnnouncementKeydown}
			{onTriggerAlbumUpload}
			{onOpenAlbumPanel}
			{onOpenAlbumPreview}
			{onEnlargeImage}
			{onEnlargeVideo}
			{onDownloadAttachment}
			{onImageContextMenu}
			{keepReason}
		/>
		{/if}
		{#if !albumAnnouncement && messageText && (message.files ? messageText !== `Shared ${message.files.length} files` : messageText !== `Shared: ${message.fileName}`)}
			{@const beside = showTranslation ? '' : dress(parseMessage(messageText, picked, drawing))}
			<!-- svelte-ignore a11y-no-static-element-interactions -->
			<div class="markdown-content" class:spoiler={covered} {...cover} use:flowMaps={{ html: covered ? '' : beside, kept: mapKept }} use:pollCards={{ ...pollPlace, html: covered ? '' : beside }} on:click={onHandleMarkdownContentClick} on:keydown={pressCover}>
				{#if showTranslation}<span class="translated-text">{@html translation}</span>{:else}{@html beside}{/if}
			</div>
		{/if}
	{:else if sentAsEmote && message.emojiUrl}
		{#if sticker && isWabiServerMediaUrl(message.emojiUrl)}
			{#key JSON.stringify([message.clientMessageId || message.id, message.emojiName, message.emojiUrl, effectiveSpoiler])}
				<StickerPlayer name={message.emojiName} address={message.emojiUrl} spoiled={effectiveSpoiler}
					messageKey={JSON.stringify([currentChannel, message.userId, message.clientMessageId || message.id])}
					timestamp={message.timestamp} />
			{/key}
		{:else if emoteCovered}
			<MediaCover covers={emoteCover} class="emoji-large {sticker ? 'is-sticker' : ''}" ratio="1" emotes={sticker ? undefined : 1} word={sticker} />
		{:else if contentOnDevice && !isWabiServerMediaUrl(message.emojiUrl)}
			<RemoteMediaGate url={message.emojiUrl}>
				<img src={shownUrl(message.emojiUrl)} alt={message.emojiName || $_('message_content.emoji_alt')} class="emoji-large {sticker ? 'is-sticker' : ''} {openedClass}" data-covers={effectiveSpoiler ? emoteCover : undefined} data-emotes={sticker ? undefined : 1} data-spoiler={effectiveSpoiler ? 'true' : 'false'} decoding="async" referrerpolicy="no-referrer" />
			</RemoteMediaGate>
		{:else}
			<img src={shownUrl(message.emojiUrl)} alt={message.emojiName || $_('message_content.emoji_alt')} class="emoji-large {sticker ? 'is-sticker' : ''} {openedClass}" data-covers={effectiveSpoiler ? emoteCover : undefined} data-emotes={sticker ? undefined : 1} data-spoiler={effectiveSpoiler ? 'true' : 'false'} loading="lazy" decoding="async" />
		{/if}
	{:else if isLongReaderMessage && !showTranslation}
	<!-- A translated long message shows as clamped plain text below; the Reader renders markdown. -->
		<LongMessagePreview
			{message}
			text={messageText}
			room={{ id: currentChannel, label: longMessageContextLabel, kind: currentChannelRecord?.type }}
			spoiler={covered}
			{keepReason}
			{pollPlace}
		/>
	{:else}
		{@const body = showTranslation ? '' : parseMessage(messageText, picked, drawing)}
		{@const drawn = showTranslation ? '' : dress(body)}
		<div class="message-text" class:is-clamped={textCollapsible && !textExpanded && !covered} use:measureLongText>
			<!-- svelte-ignore a11y-no-static-element-interactions -->
			<div class="markdown-content" class:spoiler={covered} {...cover} data-emotes={largeEmotes(showTranslation ? (translatedText ?? '').replace(/</g, '&lt;') : body)} use:flowMaps={{ html: covered ? '' : drawn, kept: mapKept }} use:pollCards={{ ...pollPlace, html: covered ? '' : drawn }} on:click={onHandleMarkdownContentClick} on:keydown={pressCover}>
				{#if showTranslation}<span class="translated-text">{@html translation}</span>{:else}{@html drawn}{/if}
			</div>
		</div>
		{#if textCollapsible && !covered}
			<button type="button" class="message-more w-btn w-btn--quiet w-btn--sm" aria-expanded={textExpanded} on:click={() => (textExpanded = !textExpanded)}>
				{textExpanded ? $_('messages.show_less') : $_('messages.show_more')}
			</button>
		{/if}
	{/if}
	{#if hasTranslation}
		<div class="translation-attribution">
			<span>{translationLanguage
				? $_('messages.translated_from', { values: { language: translationLanguage } })
				: $_('messages.translated_label')}</span>
			<span aria-hidden="true">·</span>
			<button type="button" class="translation-toggle" aria-pressed={showOriginal} on:click={() => (showOriginal = !showOriginal)}>
				{showOriginal ? $_('messages.show_translation') : $_('messages.show_original')}
			</button>
		</div>
	{:else if translationLoading}
		<div class="translation-attribution is-loading" role="status">{$_('messages.translating')}</div>
	{:else if translationError}
		<div class="translation-attribution is-error" role="status">{$_('messages.translation_error', { values: { error: translationError } })}</div>
	{/if}

	{#if !covered}
		{#if !isLongReaderMessage}
			<MessageLinkEmbeds
				{message}
				messageText={readable.text}
				{currentChannel}
				{channels}
				{displayEnhancementSettingsStore}
				{LinkPreviewComponent}
				{ensureLinkPreviewLoaded}
			/>
		{/if}

		{#if firstObjectEntity}
			<UnfurlCard entity={firstObjectEntity} showThumb={!contentOnDevice} />
		{/if}

		<SteamJoinButton messageText={readable.text} />
	{/if}
</div>

<style>
	.unreadable-row { margin: 0; color: var(--w-mute); }
	.unreadable-row__more { margin-inline-start: var(--space-2, 8px); padding: 0; border: 0; background: none; color: var(--w-accent); font: inherit; cursor: pointer; text-decoration: underline; }
	.unreadable-row__more:focus-visible { outline: 2px solid var(--w-accent); outline-offset: 2px; }
	.unreadable-row__detail { margin: var(--space-1, 4px) 0 0; color: var(--w-mute); max-width: 60ch; }

	/* Two skeleton lines while a message decrypts; same rhythm as a short message. */
	.message-opening {
		display: grid;
		gap: 6px;
		max-width: 420px;
		padding-block: 4px;
	}
	.message-opening .w-skel:nth-of-type(2) {
		width: 86%;
	}
	.message-opening .w-skel:nth-of-type(3) {
		width: 52%;
	}
	.chat-citation-list { display: flex; flex-wrap: wrap; gap: 4px; margin-bottom: 4px; }
</style>
