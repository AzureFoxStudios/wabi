<script lang="ts">
	import { plainUploadUrl, smallUrl } from '$lib/fileLinks/uploadLinks';
	import { albumsHint, type KeepReason } from '$lib/privacy/contentEgress';
	import type { Message, FileAttachment } from '$lib/socket';
	import { displayEnhancementSettingsStore } from '$lib/displayEnhancements';
	import { _ } from '$lib/i18n';
	import { parseMessage } from '$lib/markdown';
	import MessageModelViewer from './MessageModelViewer.svelte';
	import ZipPreviewPanel from '../ZipPreviewPanel.svelte';
	import { resolveAttachmentUrl } from '$lib/privacy/remoteMedia';
	import { activeServerSpoilAll, activeServerUnspoilAll } from '$lib/serverSettings';
	import { deletedAlbumNames, isAlbumDeletedByNameSet } from '$lib/albumLifecycle';
	import { promoteCacheStore } from '$lib/lorePromoteCache';
	import {
		formatFileSize,
		fileExtLabel,
		isAudio,
		isBlendFile,
		getMediaMimeType,
		isEncryptedAttachment,
		isEncryptedImageAttachment,
		isImage,
		isModelFile,
		isVideo,
		isZipFile,
		type AlbumAnnouncement
	} from './messageItemUtils';
	import { modelFamily } from '$lib/modelAttachmentPolicy';
	import { isShaderFile, type Beside } from '$lib/shaders/shaderFile';
	import { isBookFile } from '$lib/bookFile';
	import { openUploadedBook } from '$lib/openBook';
	import E2eeImage from './E2eeImage.svelte';
	import { holdPhotoSpace, loadWhenNear, withPhotoSize } from './photoSpace';
	import { isOpenedSpoiler } from './spoilerClick';
	import Icon from '$lib/components/ui/Icon.svelte';
	import SpoilerCover from '$lib/components/ui/SpoilerCover.svelte';

	export let message: Message;
	export let forceSpoiler = false;
	/** Channel this message was rendered from — the E2EE room key is per-room. */
	export let currentChannel: string = '';

	// Chat→Lore promote badge (spec 2026-08-28 P1.5). Populated on promote
	// success or when the message's context menu opens; socket push is Phase 2.
	$: singlePromote = message.fileUrl
		? $promoteCacheStore.get(message.id)?.find((p) => p.fileUrl === message.fileUrl)
		: undefined;

	// A spoiler channel, the active server's "spoiler all", or the user's
	// global "Spoiler All Messages" setting forces every message to render
	// spoiled. A server "unspoil all" override wins and reveals everything.
	$: effectiveSpoiler = $activeServerUnspoilAll
		? false
		: (message.isSpoiler || forceSpoiler || $activeServerSpoilAll || $displayEnhancementSettingsStore.spoilerAllMessagesEnabled);
	let spoilerRevealed = false;
	/** "+3" was pressed: a message says what it holds, whatever kind the files are. */
	let allFilesShown = false;
	/** A shader needs room for its sliders, so it stands under the others. */
	$: shaderFiles = keepReason || (message.files?.length ?? 0) < 2 ? [] : (message.files ?? []).filter((file) => isShaderFile(file.fileName) && !isEncryptedAttachment(file));
	$: gridFiles = (message.files ?? []).filter((file) => !shaderFiles.includes(file));
	/** What a shader can paint with: only pictures of its own message. */
	$: shaderPictures = shaderFiles.length ? gridFiles.filter((file) => isImage(file.fileName) && !isEncryptedAttachment(file)).map((file) => ({ src: file.smallCopy ? smallUrl(plainFileUrl(file.fileUrl)) : plainFileUrl(file.fileUrl), name: file.fileName ?? '' })) : [];
	$: shaderModels = shaderFiles.length ? gridFiles.filter((file) => modelFamily(file.fileName) === 'mesh' && !isEncryptedAttachment(file) && resolveAttachmentUrl(file.fileUrl).local).map((file) => ({ src: plainFileUrl(file.fileUrl), name: file.fileName ?? '' })) : [];
	$: moreFiles = gridFiles.length > 4 && !allFilesShown;
	$: mediaIsSpoiled = effectiveSpoiler && !spoilerRevealed;
	$: if (!effectiveSpoiler) spoilerRevealed = false;
	export let albumAnnouncement: AlbumAnnouncement | null;
	export let albumAnnouncementUploadName: string | null;
	export let onHandleAlbumActivate: (meta: any, hasFiles: boolean, message?: Message) => void;
	export let onHandleAlbumAnnouncementKeydown: (event: KeyboardEvent, meta: any, hasFiles: boolean, message?: Message) => void;
	export let onTriggerAlbumUpload: (meta: any, message?: Message) => void;
	export let onOpenAlbumPanel: () => void;
	export let onOpenAlbumPreview: (message: Message, fileAttachment: FileAttachment) => void;
	export let onEnlargeImage: (url: string, gallery?: string[]) => void;
	export let onEnlargeVideo: (url: string) => void;
	export let onOpenBlendImportSettings: (sourcePath: string, fileName: string, message?: Message) => void;
	export let onDownloadAttachment: (fileUrl: string, fileName: string, encryption?: any) => void;
	export let onImageContextMenu: (event: MouseEvent, message: Message) => void;
	/**
	 * Why this message's content stays on the device (privacy/contentEgress.ts), or null. Kept
	 * content shows audio, video and 3D models as file links, never as players: a file on this
	 * server can still be a playlist or model that pulls from other hosts.
	 */
	export let keepReason: KeepReason | null = null;

	/** The one attachment URL builder (privacy/remoteMedia.ts): what is rendered is what is gated. */
	function getFileUrl(fileUrl?: string): string {
		return resolveAttachmentUrl(fileUrl).url;
	}

	/** The same address without a link: for a list, a key, or another surface that shows it. */
	function plainFileUrl(fileUrl?: string): string {
		return plainUploadUrl(getFileUrl(fileUrl));
	}

	/** What the list shows of a photo: its small copy, if it has one. Opening it shows the photo itself. */
	function listedUrl(photo: { fileUrl?: string; smallCopy?: unknown }): string {
		const url = getFileUrl(photo.fileUrl);
		return photo.smallCopy ? smallUrl(url) : url;
	}

	/** An encrypted photo with a small copy may still be on its way. */
	async function enlargeSealed(photo: () => Promise<string | null>): Promise<void> {
		const url = await photo();
		if (url) onEnlargeImage(url);
	}

	/** One metadata format for every attachment: "PDF · 277.6 KB" (or "name · PNG · 890.6 KB"). */
	function fileMeta(fileName: string | undefined, fileSize: number | undefined, withName = false): string {
		const parts = [withName ? fileName : '', fileExtLabel(fileName), formatFileSize(fileSize)].filter(Boolean);
		return parts.join(' · ');
	}

	function getAlbumAnnouncementStatusLabel(meta: { name: string }, itemCount = 0): string {
		if (isAlbumDeletedByNameSet($deletedAlbumNames, meta.name)) return 'Deleted';
		if (albumAnnouncementUploadName === meta.name) return 'Uploading';
		return itemCount > 0 ? `${itemCount} items` : 'Click to upload';
	}

	function getAlbumAnnouncementSupportText(meta: { name: string }, itemCount = 0): string {
		if (isAlbumDeletedByNameSet($deletedAlbumNames, meta.name))
			return 'This album was deleted. The chat message remains for history.';
		if (albumAnnouncementUploadName === meta.name) return 'Uploading files into this shared album now.';
		if (itemCount > 0) return 'Open Albums to browse this shared album or add more files.';
		return 'Click anywhere on this row to add the first image, or open Albums to manage it.';
	}

	$: albumAnnouncementDeleted = albumAnnouncement
		? isAlbumDeletedByNameSet($deletedAlbumNames, albumAnnouncement.name)
		: false;
</script>

{#snippet shaderCard(fileUrl: string | undefined, name: string, size: number | undefined, pictures: Beside[], models: Beside[])}
	<div class="shader-container" tabindex="-1">
		{#if mediaIsSpoiled}
			<!-- Its name is covered as well, and nothing of it is fetched. -->
			<button type="button" class="shader-wait" aria-label={$_('gallery.show_spoiler')} on:click|stopPropagation={(event) => { event.currentTarget.parentElement?.focus({ preventScroll: true }); spoilerRevealed = true; }}><SpoilerCover on /></button>
		{:else}
		{#await import('./MessageShader.svelte')}<div class="shader-wait"></div>{:then module}<svelte:component this={module.default} src={plainFileUrl(fileUrl)} {name} room={currentChannel} {pictures} {models} />{:catch}<!-- The file itself is below. -->{/await}
		<a href={getFileUrl(fileUrl)} target="_blank" rel="noopener noreferrer" download={name} class="media-meta">
			<span class="sr-only">{$_('context_menu.download')} </span>{fileMeta(name, size, true)}
		</a>
		{/if}
	</div>
{/snippet}

{#if message.type === 'file' && (message.fileUrl || message.files)}
					{#if albumAnnouncement && message.files}
						{@const albumPreviewFiles = message.files
							.filter((fileAttachment) => {
								if (!fileAttachment?.fileUrl || !fileAttachment?.fileName) return false;
								if (isEncryptedAttachment(fileAttachment)) return false;
								// Kept content plays no audio/video from a URL (privacy/remoteMedia.ts rule 3).
								return isImage(fileAttachment.fileName) || (!keepReason && isVideo(fileAttachment.fileName));
							})
							.slice(0, 4)}
						<div
							class="album-message-card album-message-card--actionable"
							class:album-message-card--deleted={albumAnnouncementDeleted}
							role={albumAnnouncementDeleted || keepReason ? undefined : 'button'}
							tabindex={albumAnnouncementDeleted || keepReason ? undefined : 0}
							on:click={() => {
								if (!albumAnnouncementDeleted && !keepReason) onHandleAlbumActivate(albumAnnouncement, true, message);
							}}
							on:keydown={(event) => {
								if (!albumAnnouncementDeleted && !keepReason)
									onHandleAlbumAnnouncementKeydown(event, albumAnnouncement, true, message);
							}}
						>
							<div class="album-message-main">
								<div class="album-message-head">
									<div class="album-message-copy">
										<div class="album-message-kicker">Shared album</div>
										<div class="album-message-title">{albumAnnouncement.name}</div>
									</div>
									<span class="album-message-count">{getAlbumAnnouncementStatusLabel(albumAnnouncement, message.files.length)}</span>
								</div>
								{#if albumPreviewFiles.length > 0}
									<div class="album-message-grid">
										{#each albumPreviewFiles as fileAttachment}
											<button
												type="button"
												class="album-message-tile"
												on:click|stopPropagation={() => onOpenAlbumPreview(message, fileAttachment)}
												title={fileAttachment.fileName}
											>
												{#if isVideo(fileAttachment.fileName)}
													<video muted playsinline preload="metadata">
														<source
															src={getFileUrl(fileAttachment.fileUrl)}
															type={getMediaMimeType(fileAttachment.fileName) || undefined}
														/>
													</video>
												{:else}
													<img
														src={listedUrl(fileAttachment)}
														alt={fileAttachment.fileName}
														loading="lazy"
														decoding="async"
													/>
												{/if}
											</button>
										{/each}
									</div>
								{:else}
									<div class="album-message-empty">
										{getAlbumAnnouncementSupportText(albumAnnouncement, message.files.length)}
									</div>
								{/if}
							</div>
							<div class="album-message-actions">
								{#if albumAnnouncementDeleted}
									<span class="album-message-deleted-note">Album deleted</span>
								{:else if keepReason}
									<span class="album-message-deleted-note">{albumsHint(keepReason)}</span>
								{:else}
									<button
										type="button"
										class="album-message-btn"
										disabled={albumAnnouncementUploadName === albumAnnouncement.name}
										on:click|stopPropagation={() => onTriggerAlbumUpload(albumAnnouncement, message)}
									>
										{albumAnnouncementUploadName === albumAnnouncement.name ? 'Uploading...' : 'Add Media'}
									</button>
									<button type="button" class="album-message-btn primary" on:click|stopPropagation={onOpenAlbumPanel}>
										Open Album
									</button>
								{/if}
								{#if albumPreviewFiles.length > 0}
									<button
										type="button"
										class="album-message-btn"
										on:click|stopPropagation={() => onOpenAlbumPreview(message, albumPreviewFiles[0])}
									>
										Preview
									</button>
								{/if}
							</div>
						</div>
					{:else if message.files && message.files.length > 1}
						<!-- Multiple files gallery -->
						{#if gridFiles.length}<div class="files-gallery" class:has-more={moreFiles}>
							{#each (allFilesShown ? gridFiles : gridFiles.slice(0, 4)) as fileAttachment, index}
								{#if isImage(fileAttachment.fileName) && !isEncryptedAttachment(fileAttachment)}
									<!-- svelte-ignore a11y-click-events-have-key-events -->
									<!-- svelte-ignore a11y-no-noninteractive-element-interactions -->
									<div class="gallery-file-item" class:last-item={index === 3 && moreFiles}>
										<img
											loading="lazy"
											decoding="async"
											use:loadWhenNear
											src={listedUrl(fileAttachment)}
											alt={fileAttachment.fileName}
											class="gallery-file-image {mediaIsSpoiled ? 'spoiler' : ''}"
											data-spoiler={mediaIsSpoiled ? 'true' : 'false'}
											on:click={(e) => {
												if (e.button === 0) {
													const imageGallery = message.files
														.filter(f => isImage(f.fileName))
														.map(f => plainFileUrl(f.fileUrl));
													onEnlargeImage(plainFileUrl(fileAttachment.fileUrl), imageGallery);
												}
											}}
											title={$_('messages.media.click_enlarge')}
										/>
										{#if index === 3 && moreFiles}
											<button type="button" class="more-overlay" aria-label={$_('messages.media.show_more_files', { values: { count: gridFiles.length - 4 } })} on:click|stopPropagation|preventDefault={() => (allFilesShown = true)}>
												<span class="more-count">+{gridFiles.length - 4}</span>
											</button>
										{/if}
									</div>
								{:else if isEncryptedImageAttachment(fileAttachment)}
									<div class="gallery-file-item" class:last-item={index === 3 && moreFiles}>
										<E2eeImage
											channelId={currentChannel}
											url={plainFileUrl(fileAttachment.fileUrl)}
											encryption={fileAttachment.attachmentEncryption}
											small={fileAttachment.smallCopy}
											alt={fileAttachment.fileName}
											label={fileAttachment.fileName}
											imgClass="gallery-file-image {mediaIsSpoiled ? 'spoiler' : ''}"
											spoiled={mediaIsSpoiled}
											title={$_('messages.media.click_enlarge')}
											onActivate={(photo) => void enlargeSealed(photo)}
										/>
										{#if index === 3 && moreFiles}
											<button type="button" class="more-overlay" aria-label={$_('messages.media.show_more_files', { values: { count: gridFiles.length - 4 } })} on:click|stopPropagation|preventDefault={() => (allFilesShown = true)}>
												<span class="more-count">+{gridFiles.length - 4}</span>
											</button>
										{/if}
									</div>
								{:else if isVideo(fileAttachment.fileName) && !isEncryptedAttachment(fileAttachment) && !keepReason}
									<!-- svelte-ignore a11y-media-has-caption -->
									<!-- svelte-ignore a11y-click-events-have-key-events -->
									<!-- svelte-ignore a11y-no-noninteractive-element-interactions -->
									<div class="gallery-file-item" class:last-item={index === 3 && moreFiles}>
										<video
											class="gallery-file-video {mediaIsSpoiled ? 'spoiler' : ''}"
											data-spoiler={mediaIsSpoiled ? 'true' : 'false'}
											on:click={(e) => {
												if (e.button !== 0) return;
												if (mediaIsSpoiled && !isOpenedSpoiler(e.currentTarget)) { spoilerRevealed = true; return; }
												onEnlargeVideo(plainFileUrl(fileAttachment.fileUrl));
											}}
											title={$_('messages.media.click_enlarge')}
											preload="metadata"
										>
											<source
												src={getFileUrl(fileAttachment.fileUrl)}
												type={getMediaMimeType(fileAttachment.fileName) || undefined}
											/>
										</video>
										{#if index === 3 && moreFiles}
											<button type="button" class="more-overlay" aria-label={$_('messages.media.show_more_files', { values: { count: gridFiles.length - 4 } })} on:click|stopPropagation|preventDefault={() => (allFilesShown = true)}>
												<span class="more-count">+{gridFiles.length - 4}</span>
											</button>
										{/if}
									</div>
								{:else if isAudio(fileAttachment.fileName) && !isEncryptedAttachment(fileAttachment) && !keepReason}
									<!-- svelte-ignore a11y-media-has-caption -->
									<div class="gallery-file-item audio-item" class:last-item={index === 3 && moreFiles}>
										<audio
											controls
											class="gallery-file-audio"
										>
											<source src={getFileUrl(fileAttachment.fileUrl)} type={getMediaMimeType(fileAttachment.fileName) || undefined} />
											{$_('messages.media.audio_not_supported')}
										</audio>
										<div class="audio-file-name">{fileAttachment.fileName}</div>
										{#if index === 3 && moreFiles}
											<button type="button" class="more-overlay" aria-label={$_('messages.media.show_more_files', { values: { count: gridFiles.length - 4 } })} on:click|stopPropagation|preventDefault={() => (allFilesShown = true)}>
												<span class="more-count">+{gridFiles.length - 4}</span>
											</button>
										{/if}
									</div>
								{:else if isModelFile(fileAttachment.fileName) && !isEncryptedAttachment(fileAttachment) && !keepReason}
									<div class="gallery-file-item model-item" class:last-item={index === 3 && moreFiles}>
										<MessageModelViewer src={plainFileUrl(fileAttachment.fileUrl)} fileName={fileAttachment.fileName || $_('messages.media.model_fallback_name')} height={220} />
										<a href={getFileUrl(fileAttachment.fileUrl)} target="_blank" rel="noopener noreferrer" download={fileAttachment.fileName} class="media-meta">
											<span class="sr-only">{$_('context_menu.download')} </span>{fileMeta(fileAttachment.fileName, fileAttachment.fileSize, true)}
										</a>
										{#if index === 3 && moreFiles}
											<button type="button" class="more-overlay" aria-label={$_('messages.media.show_more_files', { values: { count: gridFiles.length - 4 } })} on:click|stopPropagation|preventDefault={() => (allFilesShown = true)}>
												<span class="more-count">+{gridFiles.length - 4}</span>
											</button>
										{/if}
									</div>
								{:else if isBlendFile(fileAttachment.fileName)}
									<div class="gallery-file-item blend-item" class:last-item={index === 3 && moreFiles}>
										<div class="gallery-file-icon-large file-ext">{fileExtLabel(fileAttachment.fileName)}</div>
										<div class="gallery-file-overlay">
											<span class="file-name-truncate">{fileAttachment.fileName}</span>
											<span class="file-size-small">{fileMeta(fileAttachment.fileName, fileAttachment.fileSize)}</span>
										</div>
										<div class="blend-actions">
											<button class="blend-import-btn" hidden={Boolean(keepReason)} on:click={() => onOpenBlendImportSettings(fileAttachment.fileUrl, fileAttachment.fileName, message)}>
												{$_('messages.blend.import_settings')}
											</button>
										</div>
										{#if index === 3 && moreFiles}
											<button type="button" class="more-overlay" aria-label={$_('messages.media.show_more_files', { values: { count: gridFiles.length - 4 } })} on:click|stopPropagation|preventDefault={() => (allFilesShown = true)}>
												<span class="more-count">+{gridFiles.length - 4}</span>
											</button>
										{/if}
									</div>
								{:else}
									<a
										href={getFileUrl(fileAttachment.fileUrl)}
										target="_blank"
										rel="noopener noreferrer"
										download={fileAttachment.fileName}
										class="gallery-file-item file-link"
										on:click|preventDefault={() => onDownloadAttachment(fileAttachment.fileUrl, fileAttachment.fileName, fileAttachment.attachmentEncryption)}
									>
										<div class="gallery-file-icon-large file-ext">{fileExtLabel(fileAttachment.fileName)}</div>
										<div class="gallery-file-overlay">
											<span class="file-name-truncate">{fileAttachment.fileName}</span>
											<span class="file-size-small">{fileMeta(fileAttachment.fileName, fileAttachment.fileSize)}</span>
											{#if isEncryptedAttachment(fileAttachment)}
												<span class="file-sealed">{$_('messages.encrypted')}</span>
											{/if}
										</div>
										{#if index === 3 && moreFiles}
											<button type="button" class="more-overlay" aria-label={$_('messages.media.show_more_files', { values: { count: gridFiles.length - 4 } })} on:click|stopPropagation|preventDefault={() => (allFilesShown = true)}>
												<span class="more-count">+{gridFiles.length - 4}</span>
											</button>
										{/if}
									</a>
								{/if}
							{/each}
						</div>{/if}
						{#each shaderFiles as shader}{@render shaderCard(shader.fileUrl, shader.fileName ?? '', shader.fileSize, shaderPictures, shaderModels)}{/each}
						{@const zipFiles = message.files.filter((fileAttachment) => isZipFile(fileAttachment.fileName))}
						{#if zipFiles.length > 0}
							<div class="multi-zip-previews">
								{#each zipFiles as zipFile}
									<ZipPreviewPanel
										fileUrl={plainFileUrl(zipFile.fileUrl)}
										fileName={zipFile.fileName || 'archive.zip'}
										fileSize={zipFile.fileSize}
										encrypted={isEncryptedAttachment(zipFile)}
									/>
								{/each}
							</div>
						{/if}
					{:else if message.fileUrl}
						{#if singlePromote}
							<span
								class="attachment-flag"
								title={singlePromote.pendingReview
									? `Staged for review → ${singlePromote.path}`
									: `Promoted to Lore → ${singlePromote.path}`}
							>
								{singlePromote.pendingReview ? 'Staged for review' : 'In Lore'}
							</span>
						{/if}
						{#if isModelFile(message.fileName) && !isEncryptedAttachment(message) && !keepReason}
						<div class="model-container">
							<MessageModelViewer src={plainFileUrl(message.fileUrl)} fileName={message.fileName || $_('messages.media.model_fallback_name')} />
							<a href={getFileUrl(message.fileUrl)} target="_blank" rel="noopener noreferrer" download={message.fileName} class="media-meta">
								<span class="sr-only">{$_('context_menu.download')} </span>{fileMeta(message.fileName, message.fileSize, true)}
							</a>
						</div>
						{:else if isShaderFile(message.fileName) && !isEncryptedAttachment(message) && !keepReason}
						{@render shaderCard(message.fileUrl, message.fileName ?? '', message.fileSize, [], [])}
						{:else if isImage(message.fileName) && !isEncryptedAttachment(message)}
						<!-- Display image inline -->
						<div class="image-container">
							<!-- svelte-ignore a11y-click-events-have-key-events -->
							<!-- svelte-ignore a11y-no-noninteractive-element-interactions -->
							<img
								loading="lazy"
								decoding="async"
								use:loadWhenNear
								use:holdPhotoSpace={withPhotoSize(plainFileUrl(message.fileUrl), message.smallCopy)}
								src={listedUrl(message)}
								alt={message.fileName}
								class="inline-image {mediaIsSpoiled ? 'spoiler' : ''}"
								data-spoiler={mediaIsSpoiled ? 'true' : 'false'}
								on:click={(e) => {
									if (e.button !== 0 || !message.fileUrl) return;
									if (mediaIsSpoiled && !isOpenedSpoiler(e.currentTarget)) { spoilerRevealed = true; return; }
									onEnlargeImage(plainFileUrl(message.fileUrl));
								}}
								on:contextmenu={(e) => onImageContextMenu(e, message)}
								title={$_('messages.media.click_enlarge_with_options')}
							/>
							<a href={getFileUrl(message.fileUrl)} target="_blank" rel="noopener noreferrer" download={message.fileName} class="media-meta">
								<span class="sr-only">{$_('context_menu.download')} </span>{fileMeta(message.fileName, message.fileSize, true)}
							</a>
						</div>
					{:else if isEncryptedImageAttachment(message)}
						<!-- Encrypted (E2EE) image: decrypted in the browser for display;
						     the file itself downloads through the decrypting path. -->
						<div class="image-container">
							<E2eeImage
								channelId={currentChannel}
								url={plainFileUrl(message.fileUrl)}
								encryption={message.attachmentEncryption}
								small={message.smallCopy}
								alt={message.fileName}
								label={message.fileName}
								imgClass="inline-image {mediaIsSpoiled ? 'spoiler' : ''}"
								spoiled={mediaIsSpoiled}
								title={$_('messages.media.click_enlarge_with_options')}
								onActivate={(photo, opened) => {
									if (mediaIsSpoiled && !opened) { spoilerRevealed = true; return; }
									void enlargeSealed(photo);
								}}
								onContextMenu={(e) => onImageContextMenu(e, message)}
							/>
							<a
								href={getFileUrl(message.fileUrl)}
								target="_blank"
								rel="noopener noreferrer"
								class="media-meta"
								on:click|preventDefault={() =>
									message.fileUrl && message.fileName &&
									onDownloadAttachment(message.fileUrl, message.fileName, message.attachmentEncryption)}
							>
								<span class="sr-only">{$_('context_menu.download')} </span>{fileMeta(message.fileName, message.fileSize, true)} <span class="file-sealed">{$_('messages.encrypted')}</span>
							</a>
						</div>
					{:else if isVideo(message.fileName) && !isEncryptedAttachment(message) && !keepReason}
						<!-- Display video with player -->
						<div class="video-container">
							<!-- svelte-ignore a11y-media-has-caption -->
							<!-- svelte-ignore a11y-click-events-have-key-events -->
							<!-- svelte-ignore a11y-no-noninteractive-element-interactions -->
							<video
								controls
								class="inline-video {mediaIsSpoiled ? 'spoiler' : ''}"
								data-spoiler={mediaIsSpoiled ? 'true' : 'false'}
								on:click={(e) => {
									if (e.button === 0 && message.fileUrl) {
										if (mediaIsSpoiled && !isOpenedSpoiler(e.currentTarget)) { spoilerRevealed = true; return; }
										onEnlargeVideo(plainFileUrl(message.fileUrl));
									}
								}}
								on:contextmenu={(e) => onImageContextMenu(e, message)}
								title={$_('messages.media.click_enlarge_with_options')}
							>
								<source src={getFileUrl(message.fileUrl)} type={getMediaMimeType(message.fileName) || undefined} />
								{$_('messages.viewer.video_not_supported')}
							</video>
							<a href={getFileUrl(message.fileUrl)} target="_blank" rel="noopener noreferrer" download={message.fileName} class="media-meta">
								<span class="sr-only">{$_('context_menu.download')} </span>{fileMeta(message.fileName, message.fileSize, true)}
							</a>
						</div>
					{:else if isAudio(message.fileName) && !isEncryptedAttachment(message) && !keepReason}
						<!-- Display audio with player -->
						<div class="audio-container">
							<!-- svelte-ignore a11y-media-has-caption -->
							<audio
								controls
								class="inline-audio"
							>
								<source src={getFileUrl(message.fileUrl)} type={getMediaMimeType(message.fileName) || undefined} />
								{$_('messages.media.audio_not_supported')}
							</audio>
							<div class="media-meta">{fileMeta(message.fileName, message.fileSize, true)}</div>
						</div>
					{:else if isBlendFile(message.fileName) && !isEncryptedAttachment(message)}
						<div class="blend-file-card">
							<div class="blend-file-head">
								<span class="file-glyph" aria-hidden="true">
									<Icon name="file" size={30} stroke={1.5} />
									<span class="file-glyph__ext">{fileExtLabel(message.fileName)}</span>
								</span>
								<div class="file-info">
									<span class="file-name">{message.fileName}</span>
									<span class="file-size">{fileMeta(message.fileName, message.fileSize)}</span>
								</div>
							</div>
							<div class="blend-file-actions">
								<button class="blend-import-btn" hidden={Boolean(keepReason)} on:click={() => message.fileUrl && message.fileName && onOpenBlendImportSettings(message.fileUrl, message.fileName, message)}>
									{$_('messages.blend.import_settings')}
								</button>
								<button class="blend-download-btn" on:click={() => message.fileUrl && message.fileName && onDownloadAttachment(message.fileUrl, message.fileName, message.attachmentEncryption)}>
									{$_('messages.blend.download')}
								</button>
							</div>
						</div>
					{:else}
						<!-- A file is its name, type and size; the card downloads it (§7.19), and a book also opens in the Reader. -->
						<div class="file-attachment">
							<span class="file-glyph" aria-hidden="true">
								<Icon name="file" size={30} stroke={1.5} />
								<span class="file-glyph__ext">{fileExtLabel(message.fileName)}</span>
							</span>
							<span class="file-info">
								<span class="file-name" title={message.fileName}>{message.fileName}</span>
								<span class="file-size">{fileMeta(message.fileName, message.fileSize)}{#if message.attachmentEncryption}<span class="file-sealed">{$_('messages.encrypted')}</span>{/if}</span>
							</span>
							{#if isBookFile(message.fileName) && !isEncryptedAttachment(message)}
								<button type="button" class="file-read w-ibtn" aria-label={$_('rti.open_in_reader', { values: { name: message.fileName } })} title={$_('rti.open_in_reader', { values: { name: message.fileName } })} on:click={() => void openUploadedBook(message.fileName || '', plainFileUrl(message.fileUrl))}>
									<Icon name="bookOpen" size={18} />
								</button>
							{/if}
							<a
								href={getFileUrl(message.fileUrl)}
								target="_blank"
								rel="noopener noreferrer"
								download={message.fileName}
								class="file-download w-ibtn"
								aria-label={$_('messages.download_file', { values: { name: message.fileName || $_('messages.file') } })}
								title={$_('messages.download_file', { values: { name: message.fileName || $_('messages.file') } })}
								on:click|preventDefault={() => message.fileUrl && message.fileName && onDownloadAttachment(message.fileUrl, message.fileName, message.attachmentEncryption)}
							>
								<Icon name="download" size={18} />
							</a>
						</div>
						{#if isZipFile(message.fileName)}
							<ZipPreviewPanel
								fileUrl={plainFileUrl(message.fileUrl)}
								fileName={message.fileName || 'archive.zip'}
								fileSize={message.fileSize}
								encrypted={isEncryptedAttachment(message)}
							/>
						{/if}
					{/if}
					{/if}
{/if}
