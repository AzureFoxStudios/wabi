<script lang="ts">
	import { _ } from '$lib/i18n';
 import { onMount } from 'svelte';
 import { getAuthToken, onAuthSessionCleared } from '$lib/authSession';
 import { getServerUrl } from '$lib/serverUrl';
 import { fetchChannel } from '$lib/api/channelAccess';
 import ProjectAIConnection from './ProjectAIConnection.svelte';
 import BotSponsorPanel from './BotSponsorPanel.svelte';
 import { backupTargetsFor, firstChoice, hasNoProgram, mayMoveRun, pausedAi, resumeTargetsFor, usableBot } from './projectAssistantTargets';
 import { bannerKey, checkpointKey, projectHasRunning, readBotsPaused, runWaitNoteKey } from './projectAssistantQueue';
 import { currentUser } from '$lib/presenceIdentity';
 import Icon from './ui/Icon.svelte';
 import LoadLine from './ui/LoadLine.svelte';
 import Notice from './ui/Notice.svelte';
 import EmptyState from './ui/EmptyState.svelte';
 import Select from './ui/Select.svelte';
 import Tooltip from './ui/Tooltip.svelte';
 let { channelId }: { channelId: string } = $props();
 type Step = { operationId:string; tool:string; arguments:unknown; result:unknown };
 type Run = { runId:string; botUserId:number; createdByUserId:number; mode:string; prompt:string; reply:string; status:string; revision:number; attempt:number; leaseUntilMicros:number; provider:string; model:string; checkpoint:string; pending:Step|null; steps:Step[]; workerId?:string; targetWorkerId?:string; viewerMayMove?:boolean; aiPaused?:boolean; recoveryCount?:number; recoveryPolicy?:{automatic:boolean;backupWorkerIds:string[];maxRecoveries:number} };
 type Worker = {workerId:string;botUserId:number;name:string;harness:string;provider:string;model:string;lastSeenMicros:number};
 type Member = { id:number; name:string; isBot:boolean; usableByYou?:boolean; aiPaused?:boolean; noProgram?:boolean };
 let runs:Run[] = $state([]), members:Member[] = $state([]);
 let workers:Worker[]=$state([]), workerId=$state(''), backups:string[]=$state([]), automatic=$state(false), resumeTargets:Record<string,string>=$state({});
 let clockOffset=$state(0), contactWindow=$state(180_000_000);
 let prompt = $state(''), bot = $state(''), mode = $state('chat'), consent = $state(false);
 let error = $state(''), loading = $state(true), busy = $state(false), epoch = 0;
 let operationId:string|null = null, botsPaused = $state(false);
 let bots = $derived(members.filter(m => m.isBot));
 let selectedWorker=$derived(workers.find(w=>w.workerId===workerId));
 let compatibleBackups=$derived(backupTargetsFor(selectedWorker,workers,members));
 let botUsable=$derived(usableBot(members,Number(bot)));
 let noProgram=$derived(hasNoProgram(members,Number(bot)));
 let hasRunning=$derived(projectHasRunning(runs));
 const ready=(w:Worker)=>w.lastSeenMicros>Date.now()*1000+clockOffset-contactWindow;
 const expired=(r:Run)=>r.leaseUntilMicros<=Date.now()*1000+clockOffset;
 const workerName=(id?:string)=>workers.find(w=>w.workerId===id)?.name??$_('project_assistant.unregistered_worker');
 function resetSelection(){workerId='';backups=[];automatic=false;operationId=null;consent=false;}
 // Owner decision (question 4): guests see runs but cannot request or control assistant work.
 let readOnly = $derived($currentUser?.isRegistered === false);
 const active = (r:Run) => ['queued','running','paused'].includes(r.status);
 const base = () => `${getServerUrl()}/api/projects/${encodeURIComponent(channelId)}`;
 const headers = () => ({ 'Content-Type':'application/json', Authorization:`Bearer ${getAuthToken()}` });
 function name(id:number) { return members.find(m => m.id === id)?.name ?? $_('project_assistant.member', { values: { id } }); }
 async function call(path:string, body?:unknown) {
  const response = await fetchChannel(channelId, `${base()}${path}`, { method:body===undefined?'GET':'POST', headers:headers(), ...(body===undefined?{}:{body:JSON.stringify(body)}) });
  const data = await response.json().catch(() => null);
  if (!response.ok) throw new Error(response.status===409?$_('project_assistant.run_changed'):data?.error ?? $_('project_assistant.unreachable', { values: { status: response.status } }));
  return data;
 }
 async function load() {
  const current = ++epoch;
  try {
   const [data, roster, computers] = await Promise.all([call('/runs'),call('/members'),call('/workers')]);
   if (current!==epoch) return;
   runs=data.runs??[]; botsPaused=readBotsPaused(data); members=roster.members??[]; workers=computers.workers??[];clockOffset=computers.serverNowMicros-Date.now()*1000;contactWindow=computers.contactWindowMicros??180_000_000;
   if (!bot && bots.length) bot=String(firstChoice(members)!.id);
  } catch (cause) { if (current===epoch) { runs=[]; members=[]; workers=[]; error=cause instanceof Error?cause.message:$_('project_assistant.could_not_load'); } }
  finally { if (current===epoch) loading=false; }
 }
 async function send() {
  if (busy || !consent || !prompt.trim() || !botUsable || noProgram || automatic && (!workerId || !backups.length)) return;
  busy=true; error=''; operationId ??= crypto.randomUUID();
  try { await call('/runs',{operationId,botUserId:Number(bot),mode,prompt:prompt.trim(),providerConsent:consent,...(workerId?{workerId}:{}),...(automatic && workerId && backups.length?{recoveryPolicy:{automatic:true,backupWorkerIds:backups,maxRecoveries:1}}:{})}); prompt=''; operationId=null; consent=false; await load(); }
  catch (cause) { error=cause instanceof Error?cause.message:$_('project_assistant.could_not_send'); }
  finally { busy=false; }
 }
 async function control(run:Run, action:string) {
  busy=true; error='';
  try { await call(`/runs/${encodeURIComponent(run.runId)}/control`,{expectedRevision:run.revision,action,...(action==='resume' && resumeTargets[run.runId]?{workerId:resumeTargets[run.runId]}:{})}); await load(); }
  catch (cause) { error=cause instanceof Error?cause.message:$_('project_assistant.could_not_control'); await load(); }
  finally { busy=false; }
 }
 onMount(() => {
  void load(); const poll=setInterval(() => { if (!busy && document.visibilityState==='visible') void load(); },2500);
  const stop=onAuthSessionCleared(() => { epoch++; runs=[]; members=[]; workers=[]; resumeTargets={};prompt=''; bot=''; resetSelection(); error=$_('project_assistant.sign_in_view'); });
  return () => { clearInterval(poll); stop(); epoch++; };
 });

 /** Steps read as sentences, never raw JSON (§9.4): the tool in words, then what it touched. */
 const stepTitle=(tool:string)=>{const words=tool.replace(/[_-]+/g,' ').trim();return words.charAt(0).toUpperCase()+words.slice(1);};
 const describe=(value:unknown):string=>{
  if(value==null)return '';
  if(typeof value==='string')return value.length>140?`${value.slice(0,140)}…`:value;
  if(typeof value==='number'||typeof value==='boolean')return String(value);
  if(Array.isArray(value))return value.length?$_(value.length===1?'project_assistant.item_one':'project_assistant.item_other', { values: { count: value.length } }):$_('project_assistant.nothing');
  if(typeof value==='object'){
   const record=value as Record<string,unknown>;
   const named=['title','name','column','status','page','summary','message'].map(key=>typeof record[key]==='string'?record[key] as string:null).find(Boolean);
   if(named)return describe(named);
   const keys=Object.keys(record);
   return keys.length?keys.slice(0,4).map(key=>key.replace(/[_-]+/g,' ')).join(', '):$_('project_assistant.nothing');
  }
  return '';
 };
 const stepSentence=(args:unknown,result:unknown)=>{const what=describe(args),outcome=describe(result);return [what&&$_('project_assistant.on_what', { values: { what } }),outcome&&$_('project_assistant.result', { values: { outcome } })].filter(Boolean).join(' ')||$_('project_assistant.no_details');};
 const pendingSentence=(pending:unknown)=>{const record=(pending&&typeof pending==='object'?pending:{}) as Record<string,unknown>;const tool=typeof record.tool==='string'?stepTitle(record.tool):$_('project_assistant.an_action');const what=describe(record.arguments);return what ? $_('project_assistant.pending_with', { values: { tool, what } }) : $_('project_assistant.pending_plain', { values: { tool } });};

 const computerOption=(w:Worker)=>({value:w.workerId,label:`${w.name}${ready(w)?'':` ${$_('project_assistant.contact_lost')}`}`,disabled:!ready(w)});
 const statusTone=(status:string)=>status==='completed'?'ok':status==='failed'||status==='cancelled'?'danger':status==='paused'?'warn':'accent';
</script>

<section class="assistant" aria-label={$_('project_assistant.aria')}>
 <LoadLine active={loading} label={$_('project_assistant.loading_assistant')} class="assistant-load" />
 <div class="page">
  <header>
   <div><h2>{$_('project_assistant.heading')}</h2><p>{$_('project_assistant.heading_intro')}</p></div>
   <Tooltip text={$_('network_health.refresh')} placement="bottom"><button type="button" class="w-ibtn" aria-label={$_('network_health.refresh')} onclick={() => void load()} disabled={busy}><Icon name="refresh" /></button></Tooltip>
  </header>
  <p class="scope"><strong>{$_('project_assistant.scope_title')}</strong> {$_('project_assistant.scope_desc')}</p>
  <ProjectAIConnection {channelId} onConnected={() => void load()} />
  <BotSponsorPanel {channelId} {members} onChanged={() => void load()} />
  {#if error}<Notice title={error} />{/if}
  {#if !loading}
  <div class="conversation" aria-label={$_('project_assistant.conversations_aria')}>
   {#if !runs.length && !error}<EmptyState icon="chat" as="h3" title={$_('project_assistant.empty_title')} text={$_('project_assistant.empty_hint')} />{/if}
   {#each runs as run (run.runId)}{@const waitNote=runWaitNoteKey(run,botsPaused,hasRunning)}{@const stopNote=checkpointKey(run)}<article class="run">
    <div class="run-heading"><strong>{name(run.botUserId)}</strong><span><span class="w-dot w-dot--{statusTone(run.status)}" aria-hidden="true"></span>{run.mode==='work'?$_('project_assistant.project_work'):$_('project_assistant.conversation')} · {run.status.replace('_',' ')}</span></div>
    <div class="said"><span>{name(run.createdByUserId)} {$_('project_assistant.asked')}</span><p>{run.prompt}</p></div>
    {#if run.reply}<div class="said reply"><span>{name(run.botUserId)}</span><p>{run.reply}</p></div>{/if}
    <div class="checkpoint" role="status">{stopNote?$_(stopNote):run.checkpoint}{#if run.workerId}<span> · {workerName(run.workerId)}</span>{/if}{#if waitNote}<span> · {$_(waitNote)}</span>{:else if run.status==='queued'}<span> · {$_('project_assistant.waiting_for', { values: { worker: run.targetWorkerId ? workerName(run.targetWorkerId) : $_('project_assistant.assigned_worker') } })}</span>{/if}{#if run.status==='running' && expired(run)}<span> · {$_('project_assistant.lease_expired')}</span>{/if}</div>
    {#if run.recoveryPolicy?.automatic}<p class="model">{$_('project_assistant.auto_recovery', { values: { count: run.recoveryCount??0, max: run.recoveryPolicy.maxRecoveries } })}</p>{/if}
    {#if run.provider}<p class="model">{run.provider} / {run.model} · {$_('project_assistant.attempt', { values: { n: run.attempt } })}</p>{/if}
    {#if run.steps.length || run.pending}<details><summary>{$_('project_assistant.recorded_steps', { values: { count: run.steps.length } })} {run.pending?$_('project_assistant.uncertain_pending'):''}</summary>{#each run.steps as step (step.operationId)}<div class="step"><strong>{stepTitle(step.tool)}</strong><p>{stepSentence(step.arguments, step.result)}</p></div>{/each}{#if run.pending}<Notice tone="warn" title={$_('project_assistant.review_before')}>{$_('project_assistant.check_pending')} {pendingSentence(run.pending)}</Notice>{/if}</details>{/if}
    {#if run.status==='completed' && !readOnly}<button class="w-btn w-btn--sm" type="button" onclick={() => { bot=String(run.botUserId); mode='chat'; consent=false; operationId=null; prompt=`Previous question:\n${run.prompt}\nAssistant reply:\n${run.reply}\n\nFollow-up:\n`; }}>{$_('project_assistant.continue_conv')}</button>{/if}
    {#if active(run) && !readOnly}<div class="run-controls">
     {#if run.status!=='paused'}<button type="button" class="w-btn w-btn--sm" disabled={busy} onclick={() => void control(run,'pause')}>{$_('project_assistant.pause')}</button>{/if}
     {#if !run.pending && (run.status==='paused' || run.status==='running' && expired(run))}
      <Select label={$_('project_assistant.resume_on')} ariaLabel={$_('project_assistant.resume_for', { values: { prompt: run.prompt } })} value={resumeTargets[run.runId] ?? ''} onchange={(value) => (resumeTargets[run.runId] = value)} options={[{ value: '', label: $_('project_assistant.prev_selected') }, ...resumeTargetsFor(run, workers, members).map(computerOption)]} />
      <button type="button" class="w-btn w-btn--sm" disabled={busy} onclick={() => void control(run,'resume')}>{$_('project_assistant.resume_saved')}</button>
      {#if !mayMoveRun(run)}<span class="note">{$_('project_assistant.move_requester_only')}</span>{/if}
     {/if}
     <button type="button" class="w-btn w-btn--sm" disabled={busy} onclick={() => void control(run,'takeover')}>{$_('project_assistant.takeover')}</button>
     <button type="button" class="w-btn w-btn--quiet w-btn--sm" disabled={busy} onclick={() => void control(run,'cancel')}>{$_('project_assistant.cancel_run')}</button>
    </div>{/if}
   </article>{/each}
  </div>
  {#if bannerKey(botsPaused, readOnly)}<div class="paused-banner"><Notice tone="warn" title={$_(bannerKey(botsPaused, readOnly) ?? '')} /></div>{/if}
  {#if readOnly}<p class="note" role="note">{$_('project_assistant.guests_read_only')}</p>{:else}
  <form onsubmit={(e) => {e.preventDefault();void send();}}>
   <h3>{$_('project_assistant.send_to_worker')}</h3>
   <p class="note">{$_('project_assistant.worker_note')}</p>
   {#if !bots.length}<p class="note">{$_('project_assistant.no_bot')}</p>{/if}
   <div class="options">
    <div><span class="w-label">{$_('project_assistant.worker_service')}</span><Select class="assistant-select" ariaLabel={$_('project_assistant.worker_service')} value={bot} onchange={(value) => { bot=value; resetSelection(); }} disabled={!bots.length} options={bots.map((member) => ({ value: String(member.id), label: usableBot(members, member.id) ? member.name : `${member.name} (${$_('project_assistant.bot_sponsored')})`, disabled: !usableBot(members, member.id) }))} /></div>
    <div><span class="w-label">{$_('project_assistant.what_it_can')}</span><Select class="assistant-select" ariaLabel={$_('project_assistant.what_it_can')} value={mode} onchange={(value) => { mode=value; operationId=null; consent=false; }} options={[{ value: 'chat', label: $_('project_assistant.reply_only') }, { value: 'work', label: $_('project_assistant.work_cards') }]} /></div>
    <div><span class="w-label">{$_('project_assistant.computer')}</span><Select class="assistant-select" ariaLabel={$_('project_assistant.worker_computer_aria')} value={workerId} onchange={(value) => { workerId=value; backups=[]; automatic=false; consent=false; operationId=null; }} options={[{ value: '', label: $_('project_assistant.service_default') }, ...workers.filter(w=>w.botUserId===Number(bot)).map(computerOption)]} /></div>
   </div>
   {#if bot && !botUsable}<p class="note" role="note">{name(Number(bot))}: {$_('project_assistant.bot_sponsored')}.</p>{:else if noProgram}<Notice tone="info" title={$_('project_assistant.no_program_title', { values: { ai: name(Number(bot)) } })} text={$_('project_assistant.no_program_note')} />{:else if pausedAi(members, Number(bot)) && !botsPaused}<Notice tone="warn" title={$_('project_assistant.ai_paused_title', { values: { ai: name(Number(bot)) } })} text={$_('project_assistant.ai_paused_note', { values: { ai: name(Number(bot)) } })} />{/if}
   {#if selectedWorker}<fieldset><legend class="w-label">{$_('project_assistant.recovery_legend')}</legend><p class="note">{$_('project_assistant.recovery_desc')}</p><label class="consent"><input class="w-check" type="checkbox" bind:checked={automatic} onchange={()=>{operationId=null;consent=false;}} /><span>{$_('project_assistant.auto_recovery_consent')}</span></label>{#if automatic}{#each compatibleBackups as computer (computer.workerId)}<label class="consent"><input class="w-check" type="checkbox" bind:group={backups} value={computer.workerId} disabled={!ready(computer)} onchange={()=>{operationId=null;consent=false;}} /><span>{computer.name} · {ready(computer)?$_('project_assistant.contact_reported'):$_('project_assistant.contact_lost_plain')}</span></label>{/each}{#if !compatibleBackups.length}<p class="note">{$_('project_assistant.no_compatible')}</p>{/if}{/if}</fieldset>{/if}
   <div><label class="w-label" for="assistant-prompt">{$_('project_assistant.your_request')}</label><textarea id="assistant-prompt" class="w-field" bind:value={prompt} maxlength="16000" rows="3" placeholder={$_('project_assistant.prompt_ph')} oninput={() => {operationId=null;}} required></textarea></div>
   <label class="consent"><input class="w-check" type="checkbox" bind:checked={consent} /><span>{mode==='work' ? $_('project_assistant.consent_work') : $_('project_assistant.consent_reply')}</span></label>
   <div class="composer-footer"><span>{$_('project_assistant.composer_footer')}</span><button class="w-btn w-btn--primary" type="submit" disabled={busy || !botUsable || noProgram || !prompt.trim() || !consent || automatic && !backups.length}>{busy?$_('project_assistant.sending'):mode==='work'?$_('project_assistant.start_work'):$_('project_assistant.send_request')}</button></div>
  </form>
  {/if}
  {/if}
 </div>
</section>

<style>
 .assistant { position: relative; min-width: 0; overflow-y: auto; background: var(--w-bg); color: var(--w-text); }
 .assistant > :global(.assistant-load) { position: absolute; inset: 0 0 auto; }
 .page { display: grid; gap: 16px; box-sizing: border-box; max-width: calc(48rem + 2 * var(--w-gutter)); padding: 24px var(--w-gutter) 40px; }
 header { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; }
 h2 { margin: 0; font: var(--w-t-title); letter-spacing: 0.005em; }
 h3 { margin: 0; font: var(--w-t-heading); }
 header p { margin: 4px 0 0; color: var(--w-mute); font: var(--w-t-ui); }
 .scope, .note { max-width: 68ch; margin: 0; color: var(--w-mute); font: var(--w-t-small); }
 .scope { padding-bottom: 16px; border-bottom: var(--w-bw) solid var(--w-line); }
 .scope strong { color: var(--w-text); font-weight: 500; }

 .conversation { display: grid; }
 .run { display: grid; justify-items: start; gap: 12px; padding: 16px 0; border-bottom: var(--w-bw) solid var(--w-line); }
 .run-heading { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 4px 12px; width: 100%; font: var(--w-t-label); }
 .run-heading > span { display: inline-flex; align-items: center; gap: 6px; color: var(--w-mute); font: var(--w-t-small); }
 .said { width: 100%; }
 .said > span { color: var(--w-faint); font: var(--w-t-micro); }
 .said p { margin: 2px 0 0; font: var(--w-t-read); overflow-wrap: anywhere; white-space: pre-wrap; }
 .reply { padding-inline-start: 14px; border-inline-start: 2px solid var(--w-line-strong); }
 .checkpoint { color: var(--w-mute); font: var(--w-t-small); }
 .model { margin: 0; color: var(--w-faint); font: var(--w-t-micro); }
 details { width: 100%; font: var(--w-t-small); }
 summary { width: fit-content; color: var(--w-mute); cursor: pointer; }
 summary:hover { color: var(--w-text); }
 summary:focus-visible { outline: 2px solid var(--w-accent); outline-offset: 2px; }
 .step { padding: 8px 0; border-bottom: var(--w-bw) solid var(--w-line); }
 .step p { margin: 2px 0 0; color: var(--w-mute); overflow-wrap: anywhere; }
 .run-controls { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }

 form { display: grid; gap: 14px; padding-top: 8px; }
 .options { display: grid; grid-template-columns: repeat(auto-fit, minmax(13rem, 1fr)); gap: 12px; }
 .options > div { min-width: 0; }
 .options :global(.assistant-select) { justify-content: space-between; width: 100%; height: 38px; border-color: var(--w-line-strong); }
 textarea.w-field { font: var(--w-t-ui); }
 fieldset { display: grid; gap: 8px; margin: 0; padding: 12px 0 0; border: 0; border-top: var(--w-bw) solid var(--w-line); }
 legend { float: inline-start; width: 100%; padding: 0; }
 .consent { display: flex; align-items: flex-start; gap: 10px; max-width: 68ch; color: var(--w-mute); font: var(--w-t-small); cursor: pointer; }
 .consent input { margin-top: 2px; }
 .composer-footer { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; }
 .composer-footer > span { max-width: 56ch; color: var(--w-faint); font: var(--w-t-small); }
</style>
