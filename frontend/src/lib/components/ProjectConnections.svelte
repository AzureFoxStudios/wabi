<script lang="ts">
	import { _ } from '$lib/i18n';
 import { onMount } from 'svelte';
 import { getAuthToken, onAuthSessionCleared } from '$lib/authSession';
 import { getServerUrl } from '$lib/serverUrl';
 import { fetchChannel } from '$lib/api/channelAccess';
 import Icon from './ui/Icon.svelte';
 import LoadLine from './ui/LoadLine.svelte';
 import Notice from './ui/Notice.svelte';
 import EmptyState from './ui/EmptyState.svelte';
 import Tooltip from './ui/Tooltip.svelte';
 let { channelId }: {channelId:string}=$props();
 type Worker={workerId:string;botUserId:number;name:string;harness:string;provider:string;model:string;lastSeenMicros:number;canRemove:boolean};
 type Run={runId:string;workerId?:string;targetWorkerId?:string;status:string;checkpoint:string;recoveryPolicy?:{automatic:boolean;backupWorkerIds:string[]}};
 let workers:Worker[]=$state([]),runs:Run[]=$state([]),members:{id:number;name:string}[]=$state([]);
 let loading=$state(true),busy=$state(false),enabled=$state(false),error=$state(''),offset=$state(0),windowMicros=$state(180_000_000),epoch=0;
 const ready=(w:Worker)=>w.lastSeenMicros>Date.now()*1000+offset-windowMicros;
 const owner=(id:number)=>members.find(m=>m.id===id)?.name??$_('pjc.service_n', { values: { id } });
 const current=(w:Worker)=>runs.find(r=>r.workerId===w.workerId && r.status==='running');
 const standby=(w:Worker)=>runs.some(r=>['queued','running','paused'].includes(r.status) && r.recoveryPolicy?.automatic && r.recoveryPolicy.backupWorkerIds.includes(w.workerId));
 async function call(path:string,method='GET'){
  const result=await fetchChannel(channelId,`${getServerUrl()}/api/projects/${encodeURIComponent(channelId)}${path}`,{method,headers:{Authorization:`Bearer ${getAuthToken()}`}});
  if(!result.ok)throw new Error(result.status===403?$_('pjc.err_perm'):$_('pjc.err_load_status', { values: { status: result.status } }));
  return result.json();
 }
 async function load(){
  const version=++epoch;
  try{
   const [computers,history,roster]=await Promise.all([call('/workers'),call('/runs'),call('/members')]);
   if(version!==epoch)return;
   enabled=computers.enabled===true;workers=computers.workers??[];runs=history.runs??[];members=roster.members??[];
   offset=computers.serverNowMicros-Date.now()*1000;windowMicros=computers.contactWindowMicros??180_000_000;error='';
  }catch(cause){if(version===epoch){workers=[];runs=[];members=[];error=cause instanceof Error?cause.message:$_('pjc.err_load');}}
  finally{if(version===epoch)loading=false;}
 }
 async function remove(worker:Worker){
  busy=true;error='';
  try{await call(`/workers/${encodeURIComponent(worker.workerId)}`,'DELETE');await load();}
  catch(cause){error=cause instanceof Error?cause.message:$_('pjc.err_remove');}
  finally{busy=false;}
 }
 onMount(()=>{
  void load();const poll=setInterval(()=>{if(!busy && document.visibilityState==='visible')void load();},5000);
  const clear=onAuthSessionCleared(()=>{epoch++;workers=[];runs=[];members=[];enabled=false;error=$_('pjc.sign_in');});
  return()=>{clearInterval(poll);clear();epoch++;};
 });
</script>
<section class="connections" aria-label={$_('pjc.aria')}>
 <LoadLine active={loading} label={$_('pjc.loading')} class="connections-load" />
 <div class="page">
  <header>
   <div><h2>{$_('user.popout.connections')}</h2><p>{$_('pjc.subtitle')}</p></div>
   <Tooltip text={$_('pjc.refresh')} placement="bottom"><button type="button" class="w-ibtn" aria-label={$_('pjc.refresh')} onclick={()=>void load()} disabled={busy}><Icon name="refresh" /></button></Tooltip>
  </header>
  <p class="note scope"><strong>{$_('pjc.workers_only')}</strong> {$_('pjc.scope_desc')}</p>
  {#if error}<Notice title={error} />{/if}
  {#if !loading && !enabled}<EmptyState icon="monitor" as="h3" title={$_('pjc.off_title')} text={$_('pjc.off_desc')} />{:else if !loading}
   {#if !workers.length}<EmptyState icon="monitor" as="h3" title={$_('pjc.first_title')}>{$_('pjc.first_desc')} {$_('pjc.no_network')}</EmptyState><details><summary>{$_('pjc.setup_details')}</summary><p class="note">{$_('pjc.setup_text')}</p></details>{/if}
   {#each workers as worker (worker.workerId)}{@const run=current(worker)}<article>
    <div class="identity"><h3><span class="w-dot {ready(worker)?'w-dot--online':'w-dot--off'}" aria-hidden="true"></span>{worker.name}</h3><span>{ready(worker)?$_('pjc.contact_recent'):$_('pjc.contact_lost')}</span>{#if worker.canRemove}<button type="button" class="w-btn w-btn--quiet w-btn--sm" disabled={busy} onclick={()=>void remove(worker)}>{$_('pjc.remove')}</button>{/if}</div>
    <dl><div><dt>{$_('pjc.ai_connection')}</dt><dd>{worker.harness.replaceAll('_',' ')}</dd></div><div><dt>{$_('pjc.provider_model')}</dt><dd>{worker.provider} / {worker.model}</dd></div><div><dt>{$_('project_assistant.worker_service')}</dt><dd>{owner(worker.botUserId)}</dd></div><div><dt>{$_('pjc.last_work')}</dt><dd>{run?run.checkpoint:$_('pjc.no_attempt')}</dd></div><div><dt>{$_('wb.export_backup')}</dt><dd>{!ready(worker)?$_('pjc.unavail_contact'):standby(worker)?$_('pjc.selected_recovery'):$_('pjc.available_manual')}</dd></div></dl>
    <p class="note">{$_('pjc.boundary')}</p>
   </article>{/each}
   <p class="note">{$_('pjc.footnote')}</p>
  {/if}
 </div>
</section>

<style>
 .connections { position: relative; min-width: 0; overflow-y: auto; background: var(--w-bg); color: var(--w-text); }
 .connections > :global(.connections-load) { position: absolute; inset: 0 0 auto; }
 .page { display: grid; gap: 16px; box-sizing: border-box; max-width: calc(48rem + 2 * var(--w-gutter)); padding: 24px var(--w-gutter) 40px; }
 header { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; }
 h2 { margin: 0; font: var(--w-t-title); letter-spacing: 0.005em; }
 header p { margin: 4px 0 0; color: var(--w-mute); font: var(--w-t-ui); }
 .note { max-width: 68ch; margin: 0; color: var(--w-mute); font: var(--w-t-small); }
 .note strong { color: var(--w-text); font-weight: 500; }
 .scope { padding-bottom: 16px; border-bottom: var(--w-bw) solid var(--w-line); }
 article { display: grid; gap: 10px; min-width: 0; padding-bottom: 16px; border-bottom: var(--w-bw) solid var(--w-line); }
 .identity { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 12px; min-height: 32px; }
 .identity h3 { display: flex; align-items: center; gap: 8px; margin: 0; font: var(--w-t-heading); }
 .identity > span { color: var(--w-mute); font: var(--w-t-small); }
 .identity button { margin-inline-start: auto; }
 dl { margin: 0; }
 dl div { display: grid; grid-template-columns: 10rem minmax(0, 1fr); gap: 12px; padding: 6px 0; border-top: var(--w-bw) solid var(--w-line); }
 dt { color: var(--w-mute); font: var(--w-t-small); }
 dd { margin: 0; font: var(--w-t-ui); overflow-wrap: anywhere; }
 details p { margin-top: 6px; }
 summary { width: fit-content; color: var(--w-mute); font: var(--w-t-small); cursor: pointer; }
 summary:hover { color: var(--w-text); }
 summary:focus-visible { outline: 2px solid var(--w-accent); outline-offset: 2px; }
 @container stage (max-width: 599.98px) { dl div { grid-template-columns: minmax(0, 1fr); gap: 2px; } }
</style>
