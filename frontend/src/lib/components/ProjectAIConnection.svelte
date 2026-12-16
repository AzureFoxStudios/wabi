<script lang="ts">
	import { _ } from '$lib/i18n';
 import { getAuthToken, onAuthSessionCleared } from '$lib/authSession';
 import { getServerUrl } from '$lib/serverUrl';
 import { currentUser } from '$lib/presenceIdentity';
 import { onMount, untrack } from 'svelte';
 import { requestStepupToken } from '$lib/api/stepup';
 import { projectBotHeaders } from '$lib/projectAIConnectionHeaders';
 import { createProjectAIConnection } from '$lib/projectAIConnectionSetup';
 import { ensureFreshAccessToken } from '$lib/api/authRefresh';
 let { channelId, startOpen = false, onConnected = () => {} }: { channelId: string; startOpen?: boolean; onConnected?: () => void } = $props();
 type Connection = { version: number; serverUrl: string; channelId: string; botUserId: number; botToken: string; runtime: { harness: 'codex'; mode: 'existing_harness'; name: string; computer: string; workspace: string } };
 let expanded = $state(untrack(() => startOpen)), busy = $state(false), consent = $state(false), name = $state('wabi-project');
 let connection: Connection | null = $state(null), error = $state(''), checked = $state(false);
 let computer = $state(''), workspace = $state('');
 // The owner's password, spent on one step-up just before create (question 11) and never kept.
 let password = $state('');
 let epoch = 0;
 let setupProject = '', setupToken: string | null = null;
 let client = $state('generic'), path = $state(''), copyStatus = $state('');
 let validPath = $derived(/^(?:\/|[A-Za-z]:[\\/])/.test(path) && !/[\x00-\x1f]/.test(path));
 let digest = $state('');
 let syncClient = $derived(client === 'codex' || client === 'hermes');
 let filename = $derived('wabi-' + digest.slice(0,12) + '.json');
 let fileArg = $derived(validPath ? "'" + path.replaceAll("'", "'\\''") + "'" : '"$HOME/Downloads/' + filename + '"');
 let canCopy = $derived(syncClient ? !!digest && (!path || validPath) : validPath);
 let setup = $derived(syncClient
   ? 'wabi-project-helper sync ' + client + ' ' + fileArg + ' ' + digest
   : JSON.stringify({ mcpServers: { ["wabi-" + digest.slice(0,12)]: { command: "wabi-project-helper", args: ["mcp", "--connection", path] } } }, null, 2));
 async function copySetup(){
   if(!canCopy || !currentConnection()) return;
   const snapshot=setup;
   try { await navigator.clipboard.writeText(snapshot); if(snapshot===setup)copyStatus=$_('pai.copied'); }
   catch { copyStatus=$_('pai.manual'); }
 }
 function retire() { epoch++; digest=''; copyStatus=''; path=''; connection = null; setupToken = null; consent = false; password = ''; checked = false; busy = false; error = ''; }
 $effect(() => { if (channelId !== setupProject) { setupProject = channelId; retire(); } });
 onMount(() => onAuthSessionCleared(retire));
 function currentConnection() {
  if (!connection || connection.channelId !== channelId || connection.serverUrl !== getServerUrl() || setupToken !== getAuthToken()) {
   retire(); error = $_('pai.err_changed'); return null;
  }
  return connection;
 }
 async function connect() {
  if (busy || !consent || !password) return;
  const spent = password; password = '';
  busy = true; error = ''; const ticket = ++epoch, origin = getServerUrl(), project = channelId, username = name.trim();
  try {
   const url = new URL(origin);
   if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) throw new Error($_('pai.err_https'));
   // The sign-in token is renewed before the step-up and read after it (question 11 review).
   const created = await createProjectAIConnection(
    { origin, project, username, password: spent, isCurrent: (token) => ticket === epoch && origin === getServerUrl() && token === getAuthToken() && project === channelId },
    { refresh: (server) => ensureFreshAccessToken(server), token: (server) => getAuthToken(server), stepup: requestStepupToken, fetch: (url, init) => fetch(url, init) },
    { password: $_('pai.err_password'), signIn: $_('pai.err_signin'), owner: $_('pai.err_owner'), setup: $_('pai.err_setup'), changed: $_('pai.err_changed2') }
   );
   if (!created) return;
   connection = { version: 1, serverUrl: origin, channelId: project, botUserId: created.botUserId, botToken: created.botToken,
    runtime: { harness: 'codex', mode: 'existing_harness', name: username, computer: computer.trim(), workspace: workspace.trim() } };
   setupToken = created.token;
   checked = false; onConnected();
  } catch (cause) {
   if (ticket === epoch && origin === getServerUrl() && project === channelId) error = cause instanceof Error ? cause.message : $_('pai.err_setup');
  } finally { if (ticket === epoch) busy = false; }
 }
 async function download() {
  const captured = currentConnection(); if (!captured) return;
  const bytes = new TextEncoder().encode(JSON.stringify(client === "codex" ? captured : {...captured, runtime:undefined}, null, 2));
  const hash = await crypto.subtle.digest("SHA-256",bytes);
  if (captured !== connection || !currentConnection()) return;
  digest = Array.from(new Uint8Array(hash), b=>b.toString(16).padStart(2,'0')).join('');
  const url = URL.createObjectURL(new Blob([bytes], { type: 'application/json' }));
  const link = document.createElement('a'); link.href = url; link.download = filename; link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
 }
 async function testAccess() {
  if (busy) return;
  const captured = currentConnection(); if (!captured) return;
  busy = true; error = ''; const ticket = epoch;
  try {
   for (const path of [`projects/${encodeURIComponent(captured.channelId)}/tasks`, `wiki/${encodeURIComponent(captured.channelId)}/pages`]) {
    const response = await fetch(`${captured.serverUrl}/api/${path}`, { headers: { Authorization: `Bot ${captured.botToken}` } });
    if (!response.ok) throw new Error($_('pai.err_refused'));
    await response.body?.cancel();
   }
   if (ticket === epoch && captured === connection && captured.serverUrl === getServerUrl() && setupToken === getAuthToken()) checked = true;
  } catch (cause) { if (ticket === epoch) { checked = false; error = cause instanceof Error ? cause.message : $_('pai.err_check'); } }
  finally { if (ticket === epoch) busy = false; }
 }
 async function disconnect() {
  if (busy) return;
  const captured = currentConnection(); if (!captured) return;
  busy = true; error = ''; const ticket = epoch, token = getAuthToken();
  try {
   const response = await fetch(`${captured.serverUrl}/api/bot/disable`, { method: 'POST', headers: projectBotHeaders('disable', token), body: JSON.stringify({ botUserId: captured.botUserId }) });
   if (!response.ok) throw new Error($_('pai.err_revoke'));
   if (ticket === epoch) { retire(); onConnected(); }
  } catch (cause) { if (ticket === epoch) error = cause instanceof Error ? cause.message : $_('pai.err_disconnect'); }
  finally { if (ticket === epoch) busy = false; }
 }
</script>

<section class="ai-connection" aria-label={$_('pai.aria')}>
 <button type="button" class="connection-toggle" aria-expanded={expanded} onclick={() => expanded = !expanded}>{$_('pai.toggle')} <span>{$_('pai.toggle_sub')}</span></button>
 {#if expanded}
 <div class="connection-body">
  <p>{$_('pai.intro')}</p>
  <dl class="connection-facts"><div><dt>{$_('pai.ai_app')}</dt><dd><select aria-label={$_('pai.ai_app')} bind:value={client} disabled={busy || !!connection} onchange={() => copyStatus=''}><option value="generic">{$_('pai.other')}</option><option value="codex">Codex</option><option value="hermes">Hermes</option></select></dd></div><div><dt>{$_('pai.conn_type')}</dt><dd>{$_('pai.conn_type_val')}</dd></div><div><dt>{$_('pai.billing')}</dt><dd>{$_('pai.billing_val')}</dd></div></dl>
  <p class="connection-note">{$_('pai.native_note')}</p>
  {#if error}<p role="alert">{error}</p>{/if}
  {#if connection}
   <p role="status"><strong>{connection.runtime.name}</strong> · {$_('pai.access_granted')}{checked ? $_('pai.read_checked') : ''}</p>
   <dl class="connection-facts"><div><dt>{$_('pai.computer_named')}</dt><dd>{connection.runtime.computer || $_('pai.not_specified')}</dd></div><div><dt>{$_('pai.workspace_named')}</dt><dd>{connection.runtime.workspace || $_('pai.not_specified')}</dd></div><div><dt>{$_('pai.service_id')}</dt><dd>#{connection.botUserId}</dd></div></dl>
   <ol>
    <li><button type="button" onclick={download}>{$_('pai.download')}</button> {$_('pai.keep_private')}</li>
    <li>{$_('pai.install')}
      <label>{$_('pai.path')}<input bind:value={path} oninput={()=>copyStatus=''} placeholder={digest ? "$HOME/Downloads/"+filename : ""} /></label>
      {#if canCopy && digest}
        <button type="button" onclick={copySetup}>{$_('pai.copy')}</button> <span aria-live="polite">{copyStatus}</span>
        <p>{syncClient?$_('pai.terminal'):$_('pai.paste')}</p><pre>{setup}</pre>
      {/if}
    </li>
    <li>{$_('pai.restart_ask')} <blockquote>{$_('pai.sample_prompt')}</blockquote></li>
   </ol>
   <div class="connection-actions"><button type="button" disabled={busy} onclick={() => void testAccess()}>{$_('pai.check_access')}</button><button type="button" disabled={busy} onclick={() => void disconnect()}>{$_('pai.revoke')}</button></div>
   <p class="connection-note">{$_('pai.access_note')}</p>
  {:else if $currentUser?.highestRole === 'owner'}
   <label>{$_('pai.conn_name')}<input bind:value={name} maxlength="80" placeholder="iris-design" /></label>
   {#if client==='codex'}<details><summary>{$_('pai.computer_opt')}</summary><label>{$_('project_assistant.computer')}<input bind:value={computer} maxlength="120" placeholder="Ronin" /></label><label>{$_('pai.local_ws')}<input bind:value={workspace} maxlength="500" placeholder="/home/operator/wabi" /></label></details>{/if}
   <label class="grant"><input type="checkbox" bind:checked={consent} />{$_('pai.consent')}</label>
   <label>{$_('pai.password')}<input type="password" bind:value={password} autocomplete="current-password" disabled={busy} /></label>
   <button type="button" disabled={busy || !consent || !password || !name.trim()} onclick={() => void connect()}>{busy ? $_('tail.connecting') : $_('pai.create')}</button>
  {:else}<p>{$_('pai.owner_only')}</p>{/if}
 </div>
 {/if}
</section>

<style>
 .ai-connection {border:1px solid var(--border-default);border-radius:var(--radius-lg);background:var(--surface-raised);max-width:62rem;margin:1rem 0;}
 select,input {min-width:0;max-width:100%;box-sizing:border-box;} button,input,select {font:inherit;color:var(--text-primary);background:var(--surface-base);border:1px solid var(--border-default);border-radius:var(--radius-md);padding:.6rem .8rem;} button {cursor:pointer;} button:disabled {opacity:.5;cursor:default;}
 .connection-toggle {width:100%;text-align:left;border:0;background:transparent;font-weight:650;display:flex;justify-content:space-between;gap:.7rem;flex-wrap:wrap;}
 .connection-toggle span,.connection-note {font-size:.75rem;color:var(--text-secondary);font-weight:400;}
 .connection-body {padding:0 1rem 1rem;font-size:.82rem;line-height:1.6;} label {display:grid;gap:.35rem;margin:.7rem 0;} .grant {display:flex;align-items:flex-start;gap:.5rem;} .grant input {margin-top:.3rem;}
 pre {white-space:pre-wrap;overflow-wrap:anywhere;padding:.7rem;background:var(--surface-base);border-radius:var(--radius-md);font-size:.72rem;} li {margin:.8rem 0;} ol {padding-left:1.3rem;} blockquote {margin:.4rem 0;padding-left:.7rem;border-left:2px solid var(--accent-primary);color:var(--text-secondary);}
 .connection-actions {display:flex;flex-wrap:wrap;gap:.5rem;} [role=alert] {color:var(--text-danger);}
 .connection-facts {display:grid;grid-template-columns:repeat(auto-fit,minmax(10rem,1fr));gap:.7rem;margin:1rem 0;} .connection-facts div {min-width:0;} dt {font-size:.7rem;color:var(--text-secondary);} dd {margin:.15rem 0 0;overflow-wrap:anywhere;} details {margin:.7rem 0;} summary {cursor:pointer;}
</style>
