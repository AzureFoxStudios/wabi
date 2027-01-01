<script lang="ts">
  /**
   * Settings › Storage: what this account wrote and the server does not have. A message to a room
   * that is gone can only be found here, and so can an edit of one.
   */
  import { channels } from '$lib/channelStore';
  import { _ } from '$lib/i18n';
  import type { Message } from '$lib/socket-types';
  import { refusedEdits } from '$lib/messageEdits';
  import { refusedEditActs, unsentActs } from '$lib/unsentActions';
  import { isInItsRoom, unsentMessages, unsentRow } from '$lib/unsentMessages';
  import { roomOfUnsent } from '$lib/unsentNotice';
  import { userLookup } from '$lib/userLookupStore';
  import type { MessagePayload } from '$lib/wabidb/types';
  import MessageDeliveryRow from './message/MessageDeliveryRow.svelte';

  const uid = $props.id();
  let rows = $state.raw<Array<{ id: string; channelId: string; findable: boolean; message: Message }>>([]);
  let again = $state(0);
  $effect(() => {
    void again;
    let over = false;
    let later: ReturnType<typeof setTimeout> | undefined;
    void Promise.all($unsentMessages.map(async (action) => ({
      id: action.id, channelId: (action.payload as MessagePayload).channelId, findable: isInItsRoom(action), message: await unsentRow(action)
    }))).then((read) => {
      if (over) return;
      rows = read;
      // An answer that does not come changes nothing that could be followed.
      if (read.some(({ message }) => message.deliveryState === 'sending' && !message.deliveryOutcome)) later = setTimeout(() => (again += 1), 5_000);
    });
    return () => { over = true; clearTimeout(later); };
  });

  const roomFor = (channelId: string, messageId: string) => ($channels && $userLookup ? roomOfUnsent(channelId, messageId) : null);
  /** Opened without a connection, Wabi does not have its rooms yet. */
  const noRoom = $derived($_($channels.length ? 'storage_settings.room_gone' : 'storage_settings.room_not_here'));
  /** Its words, or what it is. A sealed file has a made-up name. */
  function said(message: Message): string {
    const files = message.files?.length ? message.files : message.fileUrl ? [message] : [];
    return message.text?.trim() || files.map((file) => (file.attachmentEncryption ? '' : file.fileName) || $_('messages.file')).join(', ')
      || (message.gifUrl ? 'GIF' : $_('messages.message'));
  }
  /** The message box and the end of a room are in the room, not here. */
  const actsHere = (channelId: string, message: Message, here: boolean) => {
    const acts = unsentActs(channelId, message);
    return acts && { ...acts, edit: undefined, tryAgain: here ? acts.tryAgain : undefined };
  };
</script>

{#each rows as { id, channelId, findable, message } (id)}
  {@const room = roomFor(channelId, message.id)}
  <div class="w-srow">
    <div class="w-srow__text">
      <p class="w-srow__label">{room?.name ?? noRoom}</p>
      <p class="unsent__words" id={`${uid}-${message.id}`}>{said(message)}</p>
      <MessageDeliveryRow
        ownMessage
        deliveryState={message.deliveryState}
        deliveryOutcome={message.deliveryOutcome}
        deliveryError={message.deliveryError}
        about={`${uid}-${message.id}`}
        acts={actsHere(channelId, message, room !== null)}
      />
    </div>
    {#if room && findable}{@render way(room.show, message.id)}{/if}
  </div>
{/each}
{#each Object.values($refusedEdits) as edit (edit.messageId)}
  {@const room = roomFor(edit.channelId, edit.messageId)}
  <div class="w-srow">
    <div class="w-srow__text">
      <p class="w-srow__label">{room?.name ?? noRoom}</p>
      <p class="unsent__words" id={`${uid}-${edit.messageId}`}>{edit.words ?? $_('messages.message')}</p>
      <MessageDeliveryRow
        ownMessage
        deliveryState="failed"
        deliveryOutcome="rejected"
        deliveryError={$_('delivery.edit_not_saved', { values: { reason: edit.reason } })}
        about={`${uid}-${edit.messageId}`}
        acts={refusedEditActs(edit)}
      />
    </div>
    {#if room && !edit.gone}{@render way(room.show, edit.messageId)}{/if}
  </div>
{/each}

{#snippet way(show: () => void, messageId: string)}
  <div class="w-srow__control">
    <button type="button" class="w-btn w-btn--sm w-btn--quiet" aria-describedby={`${uid}-${messageId}`} onclick={show}>{$_('panels.show')}</button>
  </div>
{/snippet}

<style>
  .unsent__words {
    display: -webkit-box;
    overflow: hidden;
    margin: 0;
    color: var(--w-text);
    font: var(--w-t-chat);
    overflow-wrap: anywhere;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 3;
    line-clamp: 3;
  }
</style>
