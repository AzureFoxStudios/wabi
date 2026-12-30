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

  let rows = $state.raw<Array<{ id: string; channelId: string; findable: boolean; message: Message }>>([]);
  $effect(() => {
    let over = false;
    void Promise.all($unsentMessages.map(async (action) => ({
      id: action.id, channelId: (action.payload as MessagePayload).channelId, findable: isInItsRoom(action), message: await unsentRow(action)
    // One that is on its way at this moment is nothing to look after.
    }))).then((read) => { if (!over) rows = read.filter(({ message }) => message.deliveryState !== 'sending' || message.deliveryOutcome === 'unknown'); });
    return () => { over = true; };
  });

  const roomFor = (channelId: string, messageId?: string) => ($channels && $userLookup ? roomOfUnsent(channelId, messageId) : null);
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
  {@const room = roomFor(channelId)}
  <div class="w-srow">
    <div class="w-srow__text">
      <p class="w-srow__label">{room?.name ?? $_('storage_settings.room_gone')}</p>
      <p class="unsent__words">{said(message)}</p>
      <MessageDeliveryRow
        ownMessage
        deliveryState={message.deliveryState}
        deliveryOutcome={message.deliveryOutcome}
        deliveryError={message.deliveryError}
        acts={actsHere(channelId, message, room !== null)}
      />
    </div>
    {#if room && findable}{@render way(room.show)}{/if}
  </div>
{/each}
{#each Object.values($refusedEdits) as edit (edit.messageId)}
  {@const room = roomFor(edit.channelId, edit.messageId)}
  <div class="w-srow">
    <div class="w-srow__text">
      <p class="w-srow__label">{room?.name ?? $_('storage_settings.room_gone')}</p>
      <p class="unsent__words">{edit.words ?? $_('messages.message')}</p>
      <MessageDeliveryRow
        ownMessage
        deliveryState="failed"
        deliveryOutcome="rejected"
        deliveryError={$_('delivery.edit_not_saved', { values: { reason: edit.reason } })}
        acts={refusedEditActs(edit)}
      />
    </div>
    {#if room && !edit.gone}{@render way(room.show)}{/if}
  </div>
{/each}

{#snippet way(show: () => void)}
  <div class="w-srow__control">
    <button type="button" class="w-btn w-btn--sm w-btn--quiet" onclick={show}>{$_('panels.show')}</button>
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
