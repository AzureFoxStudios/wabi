<script lang="ts">
	import { _ } from '$lib/i18n';
 import { onMount } from 'svelte';
 import { getAuthToken, onAuthSessionCleared } from '$lib/authSession';
 import { getServerUrl } from '$lib/serverUrl';
 import { fetchChannel } from '$lib/api/channelAccess';
 import ProjectAIConnection from './ProjectAIConnection.svelte';
 import BotSponsorPanel from './BotSponsorPanel.svelte';
 import { backupTargetsFor, mayMoveRun, pausedAi, resumeTargetsFor, usableBot } from './projectAssistantTargets';
 import { bannerKey, checkpointKey, projectHasRunning, readBotsPaused, runWaitNoteKey } from './projectAssistantQueue';
 import { currentUser } from '$lib/presenceIdentity';
 let { channelId }: { channelId: string } = $props();
 type Step = { operationId:string; tool:string; arguments:unknown; result:unknown };
 type Run = { runId:string; botUserId:number; createdByUserId:number; mode:string; prompt:string; reply:string; status:string; revision:number; attempt:number; leaseUntilMicros:number; provider:string; model:string; checkpoint:string; pending:Step|null; steps:Step[]; workerId?:string; targetWorkerId?:string; viewerMayMove?:boolean; aiPaused?:boolean; recoveryCount?:number; recoveryPolicy?:{automatic:boolean;backupWorkerIds:string[];maxRecoveries:number} };
 type Worker = {workerId:string;botUserId:number;name:string;harness:string;provider:string;model:string;lastSeenMicros:number};
 type Member = { id:number; name:string; isBot:boolean; usableByYou?:boolean; aiPaused?:boolean };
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
   if (!bot && bots.length) bot=String((bots.find(m=>usableBot(members,m.id))??bots[0]).id);
  } catch (cause) { if (current===epoch) { runs=[]; members=[]; workers=[]; error=cause instanceof Error?cause.message:$_('project_assistant.could_not_load'); } }
  finally { if (current===epoch) loading=false; }
 }
 async function send() {
  if (busy || !consent || !prompt.trim() || !botUsable || automatic && (!workerId || !backups.length)) return;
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
</script>
<section class="assistant" aria-label={$_('project_assistant.aria')}>
 <header><div><p class="eyebrow">{$_('project_assistant.heading_eyebrow')}</p><h2>{$_('project_assistant.heading')}</h2><p>{$_('project_assistant.heading_intro')}</p></div><button type="button" onclick={() => void load()} disabled={busy}>{$_('network_health.refresh')}</button></header>
 <div class="scope"><strong>{$_('project_assistant.scope_title')}</strong><span>{$_('project_assistant.scope_desc')}</span></div>
 <ProjectAIConnection {channelId} onConnected={() => void load()} />
 <BotSponsorPanel {channelId} {members} onChanged={() => void load()} />
 {#if error}<p class="error" role="alert">{error}</p>{/if}
 {#if loading}<p role="status">{$_('project_assistant.loading_assistant')}</p>{:else}
 <div class="conversation" aria-label={$_('project_assistant.conversations_aria')}>
  {#if !runs.length}<div class="empty"><span aria-hidden="true">✧</span><h3>{$_('project_assistant.empty_title')}</h3><p>{$_('project_assistant.empty_hint')}</p></div>{/if}
  {#each runs as run (run.runId)}{@const waitNote=runWaitNoteKey(run,botsPaused,hasRunning)}{@const stopNote=checkpointKey(run)}<article class="run">
   <div class="run-heading"><strong>{name(run.botUserId)}</strong><span>{run.mode==='work'?$_('project_assistant.project_work'):$_('project_assistant.conversation')} · {run.status.replace('_',' ')}</span></div>
   <div class="human-message"><span>{name(run.createdByUserId)} {$_('project_assistant.asked')}</span><p>{run.prompt}</p></div>
   {#if run.reply}<div class="reply"><span>{name(run.botUserId)}</span><p>{run.reply}</p></div>{/if}
   <div class="checkpoint" role="status">{stopNote?$_(stopNote):run.checkpoint}{#if run.workerId}<span> · {workerName(run.workerId)}</span>{/if}{#if waitNote}<span> · {$_(waitNote)}</span>{:else if run.status==='queued'}<span> · {$_('project_assistant.waiting_for', { values: { worker: run.targetWorkerId ? workerName(run.targetWorkerId) : $_('project_assistant.assigned_worker') } })}</span>{/if}{#if run.status==='running' && expired(run)}<span> · {$_('project_assistant.lease_expired')}</span>{/if}</div>
   {#if run.recoveryPolicy?.automatic}<p class="model">{$_('project_assistant.auto_recovery', { values: { count: run.recoveryCount??0, max: run.recoveryPolicy.maxRecoveries } })}</p>{/if}
   {#if run.provider}<p class="model">{run.provider} / {run.model} · {$_('project_assistant.attempt', { values: { n: run.attempt } })}</p>{/if}
   {#if run.steps.length || run.pending}<details><summary>{$_('project_assistant.recorded_steps', { values: { count: run.steps.length } })}{run.pending?$_('project_assistant.uncertain_pending'):''}</summary>{#each run.steps as step (step.operationId)}<div class="step"><strong>{stepTitle(step.tool)}</strong><p>{stepSentence(step.arguments, step.result)}</p></div>{/each}{#if run.pending}<div class="error"><strong>{$_('project_assistant.review_before')}</strong><p>{$_('project_assistant.check_pending')}</p><p>{pendingSentence(run.pending)}</p></div>{/if}</details>{/if}
   {#if run.status==='completed' && !readOnly}<button class="continue" type="button" onclick={() => { bot=String(run.botUserId); mode='chat'; consent=false; operationId=null; prompt=`Previous question:\n${run.prompt}\nAssistant reply:\n${run.reply}\n\nFollow-up:\n`; }}>{$_('project_assistant.continue_conv')}</button>{/if}
   {#if active(run) && !readOnly}<div class="run-controls">{#if run.status!=='paused'}<button type="button" disabled={busy} onclick={() => void control(run,'pause')}>{$_('project_assistant.pause')}</button>{/if}{#if !run.pending && (run.status==='paused' || run.status==='running' && expired(run))}<label>{$_('project_assistant.resume_on')}<select aria-label={$_('project_assistant.resume_for', { values: { prompt: run.prompt } })} bind:value={resumeTargets[run.runId]}><option value="">{$_('project_assistant.prev_selected')}</option>{#each resumeTargetsFor(run, workers, members) as computer (computer.workerId)}<option value={computer.workerId} disabled={!ready(computer)}>{computer.name}{ready(computer)?'':$_('project_assistant.contact_lost')}</option>{/each}</select>{#if !mayMoveRun(run)}<span class="move-note">{$_('project_assistant.move_requester_only')}</span>{/if}</label><button type="button" disabled={busy} onclick={() => void control(run,'resume')}>{$_('project_assistant.resume_saved')}</button>{/if}<button type="button" disabled={busy} onclick={() => void control(run,'takeover')}>{$_('project_assistant.takeover')}</button><button type="button" disabled={busy} onclick={() => void control(run,'cancel')}>{$_('project_assistant.cancel_run')}</button></div>{/if}
  </article>{/each}
 </div>
 {#if bannerKey(botsPaused, readOnly)}<p class="paused-banner" role="status">{$_(bannerKey(botsPaused, readOnly) ?? '')}</p>{/if}
 {#if readOnly}<p class="worker-note" role="note">{$_('project_assistant.guests_read_only')}</p>{:else}
 <form onsubmit={(e) => {e.preventDefault();void send();}}>
  <h3>{$_('project_assistant.send_to_worker')}</h3>
  <p class="worker-note">{$_('project_assistant.worker_note')}</p>
  {#if !bots.length}<p>{$_('project_assistant.no_bot')}</p>{/if}
  <div class="composer-options"><label>{$_('project_assistant.worker_service')}<select bind:value={bot} onchange={resetSelection} disabled={!bots.length}>{#each bots as member (member.id)}<option value={String(member.id)} disabled={!usableBot(members, member.id)}>{member.name}{usableBot(members, member.id)?'':` (${$_('project_assistant.bot_sponsored')})`}</option>{/each}</select></label><label>{$_('project_assistant.what_it_can')}<select bind:value={mode} onchange={() => {operationId=null;consent=false;}}><option value="chat">{$_('project_assistant.reply_only')}</option><option value="work">{$_('project_assistant.work_cards')}</option></select></label></div>
  {#if bot && !botUsable}<p class="worker-note" role="note">{name(Number(bot))}: {$_('project_assistant.bot_sponsored')}.</p>{:else if pausedAi(members, Number(bot)) && !botsPaused}<p class="paused-banner" role="status">{$_('project_assistant.ai_paused_note', { values: { ai: name(Number(bot)) } })}</p>{/if}
  <label class="prompt-label">{$_('project_assistant.computer')}<select aria-label={$_('project_assistant.worker_computer_aria')} bind:value={workerId} onchange={()=>{backups=[];automatic=false;consent=false;operationId=null;}}><option value="">{$_('project_assistant.service_default')}</option>{#each workers.filter(w=>w.botUserId===Number(bot)) as computer (computer.workerId)}<option value={computer.workerId} disabled={!ready(computer)}>{computer.name}{ready(computer)?'':$_('project_assistant.contact_lost')}</option>{/each}</select></label>
  {#if selectedWorker}<fieldset class="recovery"><legend>{$_('project_assistant.recovery_legend')}</legend><p>{$_('project_assistant.recovery_desc')}</p><label class="consent"><input type="checkbox" bind:checked={automatic} onchange={()=>{operationId=null;consent=false;}} /><span>{$_('project_assistant.auto_recovery_consent')}</span></label>{#if automatic}{#each compatibleBackups as computer (computer.workerId)}<label class="consent"><input type="checkbox" bind:group={backups} value={computer.workerId} disabled={!ready(computer)} onchange={()=>{operationId=null;consent=false;}} /><span>{computer.name} · {ready(computer)?$_('project_assistant.contact_reported'):$_('project_assistant.contact_lost_plain')}</span></label>{/each}{#if !compatibleBackups.length}<p>{$_('project_assistant.no_compatible')}</p>{/if}{/if}</fieldset>{/if}
  <label class="prompt-label">{$_('project_assistant.your_request')}<textarea bind:value={prompt} maxlength="16000" rows="3" placeholder={$_('project_assistant.prompt_ph')} oninput={() => {operationId=null;}} required></textarea></label>
  <label class="consent"><input type="checkbox" bind:checked={consent} /><span>{mode==='work' ? $_('project_assistant.consent_work') : $_('project_assistant.consent_reply')}</span></label>
  <div class="composer-footer"><span>{$_('project_assistant.composer_footer')}</span><button class="send" type="submit" disabled={busy || !botUsable || !prompt.trim() || !consent || automatic && !backups.length}>{busy?$_('project_assistant.sending'):mode==='work'?$_('project_assistant.start_work'):$_('project_assistant.send_request')}</button></div>
 </form>
 {/if}
 {/if}
</section>
<style>
 .assistant {height:100%;overflow:auto;padding:1.4rem 4rem 2rem clamp(1rem,3vw,2.25rem);box-sizing:border-box;background:var(--w-bg2);color:var(--w-text);}
 header {display:flex;justify-content:space-between;align-items:center;gap:1rem;} h2 {margin:0;font-size:1.5rem;letter-spacing:-.025em;} header p {color:var(--w-mute);font-size:.8rem;}
 .eyebrow {font-size:.65rem!important;letter-spacing:.13em;color:var(--w-accent)!important;font-weight:700;} button {font:inherit;cursor:pointer;border:1px solid var(--w-line-strong);background:var(--w-raise);color:var(--w-text);border-radius:calc(10px * var(--w-rs, 1));padding:.5rem .75rem;} button:disabled {opacity:.5;cursor:default;}
 .scope {display:flex;gap:.8rem;flex-wrap:wrap;background:color-mix(in srgb,var(--w-accent) 8%,var(--w-raise));border:1px solid var(--w-line);padding:.8rem 1rem;border-radius:calc(14px * var(--w-rs, 1));font-size:.76rem;} .scope span {color:var(--w-mute);}
 .recovery {margin:.8rem 0 0;border:1px solid var(--w-line);border-radius:calc(10px * var(--w-rs, 1));padding:.8rem;} .recovery legend {font-size:.75rem;} .recovery p {font-size:.75rem;color:var(--w-mute);line-height:1.5;} .run-controls label {display:grid;gap:.3rem;}
 .conversation {display:grid;gap:1rem;padding:1.2rem 0;max-width:62rem;} .empty {text-align:center;padding:2rem;color:var(--w-mute);} .empty>span {font-size:2rem;color:var(--w-accent);} .empty h3 {color:var(--w-text);margin:.6rem 0;}
 .run {border:1px solid var(--w-line);border-radius:calc(14px * var(--w-rs, 1));padding:1rem;background:var(--w-raise);} .run-heading {display:flex;justify-content:space-between;flex-wrap:wrap;gap:.4rem;font-size:.8rem;} .run-heading>span,.model {color:var(--w-mute);font-size:.7rem;}
 .human-message,.reply {margin-top:.8rem;padding:.75rem 1rem;border-radius:calc(10px * var(--w-rs, 1));background:var(--w-bg2);} .reply {border-left:2px solid var(--w-accent);} .human-message>span,.reply>span {font-size:.65rem;color:var(--w-mute);font-weight:700;} .human-message p,.reply p {white-space:pre-wrap;overflow-wrap:anywhere;font-size:.85rem;line-height:1.6;margin:.3rem 0 0;}
 .checkpoint {margin-top:.8rem;color:var(--w-mute);font-size:.75rem;line-height:1.5;} .model {margin:.3rem 0;} details {margin-top:.8rem;font-size:.75rem;} summary {cursor:pointer;} .step p, .error p {margin:.2rem 0 0;overflow-wrap:anywhere;color:var(--w-mute);font-size:.75rem;line-height:1.5;} .step {margin:.7rem 0;padding:.7rem;background:var(--w-bg2);border-radius:calc(10px * var(--w-rs, 1));} .run-controls {display:flex;flex-wrap:wrap;gap:.4rem;margin-top:.8rem;font-size:.75rem;}
 form {max-width:62rem;padding:1rem;border:1px solid var(--w-line-strong);border-radius:calc(14px * var(--w-rs, 1));background:var(--w-raise);} .composer-options {display:flex;gap:.8rem;flex-wrap:wrap;} label {font-size:.75rem;color:var(--w-mute);} .composer-options label,.prompt-label {display:grid;gap:.4rem;flex:1;} select,textarea {font:inherit;border:1px solid var(--w-line-strong);border-radius:calc(10px * var(--w-rs, 1));padding:.6rem .7rem;background:var(--w-bg2);color:var(--w-text);} textarea {width:100%;box-sizing:border-box;resize:vertical;} .prompt-label {margin-top:.8rem;}
 form h3 {font-size:.9rem;margin:0 0 .4rem;} .worker-note {font-size:.75rem;color:var(--w-mute);line-height:1.5;margin:0 0 1rem;}
 .move-note {max-width:22rem;line-height:1.5;} .paused-banner {max-width:62rem;box-sizing:border-box;margin:0 0 1rem;padding:.8rem 1rem;border:1px solid color-mix(in srgb,var(--w-warn) 60%,transparent);border-radius:calc(14px * var(--w-rs, 1));background:var(--w-raise);font-size:.8rem;line-height:1.55;}
 form .paused-banner {margin:.8rem 0 0;}
 select {max-width:100%;min-width:0;} .composer-options label {min-width:0;}
 .consent {display:flex;align-items:flex-start;gap:.5rem;margin-top:.8rem;line-height:1.5;} .consent input {margin-top:.2rem;} .composer-footer {display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:.8rem;margin-top:.8rem;} .composer-footer>span {font-size:.7rem;color:var(--w-mute);} .send {background:var(--w-accent);color:var(--w-on-accent);border:0;font-weight:650;} .error {padding:.7rem;border-radius:calc(10px * var(--w-rs, 1));background:color-mix(in srgb,var(--w-danger) 12%,var(--w-bg2));color:var(--w-danger);font-size:.8rem;}
 @media(max-width:700px) {.assistant {padding:1rem 3rem 1.5rem 1rem;} header {align-items:flex-start;} .run-heading {flex-direction:column;}}
</style>
