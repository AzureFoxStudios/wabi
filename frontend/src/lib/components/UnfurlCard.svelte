<script lang="ts">
  import { _ } from '$lib/i18n';
  import Icon from '$lib/components/ui/Icon.svelte';
  import type { IconName } from '$lib/components/ui/icons';
  import { objectRefStore } from '$lib/objectRefRegistry';
  import { channels } from '$lib/channelStore';
  import { navigateToRef } from '$lib/navigateToRef';
  import type { MessageEntity } from '$lib/socket';
  import type { ObjectRefRecord } from '$lib/objectRefRegistry';
  import type { NavRef } from '$lib/navigateToRef';

  export let entity: MessageEntity;
  /** false under experimental encryption: the thumbnail URL comes from the message itself. */
  export let showThumb = true;

  $: record = findRecordInStore(entity.kind, entity.targetId, $objectRefStore);

  function findRecordInStore(
    kind: string,
    id: string,
    map: Map<string, ObjectRefRecord>
  ): ObjectRefRecord | undefined {
    for (const r of map.values()) {
      if (r.kind === kind && r.id === id) return r;
    }
    return undefined;
  }

  // A work that was covered after somebody linked it: the message still has its name and could have its picture.
  $: isWork = entity.kind === 'gallery_work';
  $: displayTitle = (isWork && record?.covered && record.title) || entity.previewTitle || record?.title || entity.label;
  $: displaySubtitle = entity.previewSubtitle || record?.subtitle || $channels.find((channel) => channel.id === record?.channelId)?.name || '';
  $: displayStatus = entity.previewStatus || record?.status;
  $: thumbUrl = (!isWork && entity.previewThumbUrl) || record?.thumbUrl;
  $: hasContent = !!(displayTitle || thumbUrl);

  const KINDS: Record<string, { icon: IconName; key: string }> = {
    forum_post: { icon: 'forum', key: 'unfurl.forum' },
    wiki_page: { icon: 'book', key: 'unfurl.wiki' },
    gallery_work: { icon: 'image', key: 'unfurl.gallery' },
    place: { icon: 'map', key: 'unfurl.place' }
  };
  $: kind = KINDS[entity.kind] ?? { icon: 'box' as IconName, key: 'unfurl.object' };

  function getNavRef(): NavRef | null {
    switch (entity.kind) {
      case 'forum_post':
        return { kind: 'forum_post', postId: entity.targetId, channelId: record?.channelId };
      case 'wiki_page':
        return { kind: 'wiki_page', pageId: entity.targetId, channelId: record?.channelId };
      case 'gallery_work':
        return { kind: 'gallery_work', workId: entity.targetId, channelId: record?.channelId };
      case 'place':
        return {
          kind: 'place',
          placeId: entity.targetId,
          layerId: entity.layerId ?? undefined,
          poiId: entity.poiId ?? undefined
        };
      default:
        return null;
    }
  }

  async function handleClick() {
    const ref = getNavRef();
    if (ref) {
      await navigateToRef(ref);
    } else {
      console.info('[UnfurlCard] No navigation target for kind:', entity.kind, 'id:', entity.targetId);
    }
  }
</script>

{#if hasContent}
  <button type="button" class="unfurl" on:click|stopPropagation={handleClick}>
    {#if thumbUrl && showThumb}<img src={thumbUrl} alt="" loading="lazy" />{:else}<span class="glyph"><Icon name={kind.icon} /></span>{/if}
    <span class="text">
      <span class="title">{displayTitle}</span>
      <span class="sub">{[$_(kind.key), displaySubtitle, displayStatus].filter(Boolean).join(' · ')}</span>
    </span>
  </button>
{/if}

<style>
  .unfurl {
    display: flex;
    align-items: center;
    gap: 12px;
    width: fit-content;
    min-width: 200px;
    max-width: min(360px, 100%);
    margin-top: 6px;
    padding: 8px 12px 8px 8px;
    border: var(--w-bw) solid var(--w-line);
    border-radius: var(--radius-md);
    background: var(--w-lift);
    color: var(--w-text);
    text-align: start;
    cursor: pointer;
    transition: border-color var(--w-dur-1) var(--w-ease);
  }
  .unfurl:hover {
    border-color: var(--w-line-strong);
  }
  .glyph,
  img {
    flex: none;
    width: 40px;
    height: 40px;
    border-radius: var(--radius-sm);
  }
  .glyph {
    display: grid;
    place-items: center;
    background: var(--w-raise);
    color: var(--w-mute);
  }
  img {
    object-fit: cover;
  }
  .text {
    display: grid;
    min-width: 0;
  }
  .text > * {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .title {
    font: var(--w-t-label);
  }
  .sub {
    color: var(--w-mute);
    font: var(--w-t-caption);
  }
</style>
