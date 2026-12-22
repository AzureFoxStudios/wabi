<script lang="ts">
  import { currentUser } from '$lib/socket';
  import { getServerUrl } from '$lib/serverUrl';
  import { authSessionGeneration } from '$lib/authSession';
  import { _ } from '$lib/i18n';
  import { showToast } from '$lib/toast';
  import { gamesDialog } from './navigation';
  let Workspace = $state<typeof import('./GamesWorkspace.svelte').default | null>(null);
  $effect(() => {
    const request=$gamesDialog;
    const id=$currentUser?.dbUserId;
    if (request && (String(id)!==request.owner || getServerUrl()!==request.server || authSessionGeneration(request.server)!==request.generation)) {
      gamesDialog.set(null); return;
    }
    if (request && !Workspace) {
      let alive=true;
      import('./GamesWorkspace.svelte').then(m=>{if(alive) Workspace=m.default;}).catch(()=>{if(alive) {gamesDialog.set(null);showToast($_('games_ws.open_failed'),'error');}});
      return ()=>{alive=false;};
    }
  });
</script>
{#if $gamesDialog && Workspace}
  {#key $gamesDialog}
    <Workspace request={$gamesDialog} onclose={() => gamesDialog.set(null)} />
  {/key}
{/if}
