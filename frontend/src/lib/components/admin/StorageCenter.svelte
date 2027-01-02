<script lang="ts">
	import { confirmAction, splitQuestion } from '$lib/confirm';
	import { _ } from '$lib/i18n';
	import UploadLinksRow from './UploadLinksRow.svelte';
	import { onMount } from 'svelte';
	import { activeServerUrl } from '$lib/serverUrl';
	import { getAuthToken } from '$lib/authSession';
	import { currentUser, serverMembers } from '$lib/socket';
	import { storageListNote } from '$lib/storageListNote';
	import { isDiskProblem, storageDiskLabelKey, whatHelps, type OnDisk } from './storageFileState';
	import { canOfferUploadRevoke, removeWithPrivateChatConfirm } from '$lib/adminRankAffordances';

	type StorageFile = OnDisk & { filename:string; originalName:string; channelId:string|null; uploaderId:number|null; kind:string; size:number; createdAt:string };
	type StorageSummary = { kind:string; count:number; bytes:number };
	let files: StorageFile[] = $state([]);
	let summary: StorageSummary[] = $state([]);
	let totalBytes = $state(0);
	let fileCount = $state(0);
	let hiddenPrivateFiles = $state<unknown>(0);
	/** Missing ones among those that are not listed. */
	let hiddenLostFiles = $state(0);
	/** Where the files are on the server. Only the owner is told. */
	let folder = $state<string | null>(null);
	let loading = $state(true);
	let busy = $state<string | null>(null);
	let error = $state('');
	let query = $state('');
	let kind = $state('all');
	const isOwner = $derived(($currentUser?.highestRole ?? '').toLowerCase() === 'owner');
	// Revoke only where the server would allow it: a non-owner needs the uploader's lower rank.
	const offerRevoke = (file: StorageFile) => canOfferUploadRevoke($currentUser, file, $serverMembers.find(member => member.dbUserId === file.uploaderId)?.highestRole);
	const LOST = 'lost';
	const lostFiles = $derived(files.filter(isDiskProblem).length);
	const visibleFiles = $derived(files.filter(file => (kind === 'all' || (kind === LOST ? isDiskProblem(file) : file.kind === kind)) && (!query.trim() || `${file.originalName} ${file.filename} ${file.channelId ?? ''}`.toLowerCase().includes(query.trim().toLowerCase()))));

	const listNote = $derived(storageListNote({ isOwner, hiddenPrivateFiles, listed: files.length, visible: visibleFiles.length, query, kind }));

	function formatBytes(bytes:number){ if(bytes < 1024) return `${bytes} ${$_('storage_center.unit_b')}`; const units=[$_('storage_center.unit_kb'),$_('storage_center.unit_mb'),$_('storage_center.unit_gb'),$_('storage_center.unit_tb')]; let n=bytes/1024,i=0; while(n>=1024&&i<units.length-1){n/=1024;i++;} return `${n >= 10 ? n.toFixed(1) : n.toFixed(2)} ${units[i]}`; }
	function token(){ return getAuthToken($activeServerUrl); }
	async function call(path:string, init:RequestInit={}){ const auth=token(); if(!auth) throw new Error($_('storage_center.sign_in')); const res=await fetch(`${$activeServerUrl}${path}`,{...init,credentials:'include',headers:{Authorization:`Bearer ${auth}`,'Content-Type':'application/json',...(init.headers??{})}}); const body=await res.json().catch(()=>({})); return { status: res.status, body }; }
	function failure(answer:{status:number; body:unknown}){ const message=(answer.body as {error?:unknown}|null)?.error; return new Error(typeof message==='string'&&message?message:$_('storage_center.request_failed', { values: { status: answer.status } })); }
	async function api(path:string, init:RequestInit={}){ const answer=await call(path,init); if(answer.status<200||answer.status>=300) throw failure(answer); return answer.body as any; }
	// A file in a private chat the owner is not in is removed only after a confirm naming that chat.
	const askPrivateChat = (name:string) => confirmAction({ title: $_('storage_center.private_chat_title'), body: $_('storage_center.confirm_private_chat', { values: { name } }), confirm: $_('ask.remove'), cancel: $_('common.cancel'), danger: true });
	async function refresh(){ loading=true; error=''; try{const data=await api('/api/server-center/storage');files=data.files??[];summary=data.summary??[];totalBytes=data.totalBytes??0;fileCount=data.fileCount??0;hiddenPrivateFiles=data.hiddenPrivateFiles;hiddenLostFiles=data.hiddenLostFiles??0;folder=data.folder??null;}catch(cause){error=cause instanceof Error?cause.message:$_('storage_center.err_read');}finally{loading=false;} }
	async function revoke(file:StorageFile){ busy=file.filename; error=''; try{const result=await removeWithPrivateChatConfirm(confirmId=>call('/api/admin/uploads/revoke',{method:'POST',body:JSON.stringify(confirmId?{filename:file.filename,confirmConversationId:confirmId}:{filename:file.filename})}),askPrivateChat); if(result==='declined') return; if(result!=='done') throw failure(result); files=files.map(item=>item.filename===file.filename?{...item,revoked:true}:item);}catch(cause){error=cause instanceof Error?cause.message:$_('storage_center.err_revoke');}finally{busy=null;} }
	async function deleteBytes(file:StorageFile){ if(!isOwner) return; if(!(await confirmAction({ ...splitQuestion($_('storage_center.confirm_delete', { values: { name: file.originalName } })), confirm: $_('ask.delete'), cancel: $_('common.cancel'), danger: true }))) return; busy=file.filename; error=''; try{const result=await removeWithPrivateChatConfirm(confirmId=>call(`/api/server-center/storage/${encodeURIComponent(file.filename)}${confirmId?`?confirmConversationId=${encodeURIComponent(confirmId)}`:''}`,{method:'DELETE'}),askPrivateChat); if(result==='declined') return; if(result!=='done') throw failure(result); files=files.map(item=>item.filename===file.filename?{...item,onDisk:false,revoked:true}:item);await refresh();}catch(cause){error=cause instanceof Error?cause.message:$_('storage_center.err_delete');}finally{busy=null;} }
	onMount(()=>{void refresh();});
</script>

<div class="storage-center">
	<section class="sc-hero"><div><h2>{$_('storage_center.hero_title')}</h2><p>{$_('storage_center.hero_body')}</p></div><button type="button" class="w-btn w-btn--sm" onclick={refresh} disabled={loading}>{loading?$_('storage_center.scanning'):$_('storage_center.refresh')}</button></section>
	<UploadLinksRow />
	<div class="sc-panel meter"><div><span>{$_('storage_center.recorded')}</span><strong>{formatBytes(totalBytes)}</strong><small>{$_('storage_center.files_in_registry', { values: { count: fileCount.toLocaleString() } })}</small></div><p>{$_('storage_center.meter_note')}</p></div>
	<div class="summary">{#each [...summary].sort((a,b)=>b.bytes-a.bytes) as row (row.kind)}<button class:active={kind===row.kind} onclick={()=>kind=kind===row.kind?'all':row.kind}><span>{row.kind}</span><strong>{formatBytes(row.bytes)}</strong><small>{$_('storage_center.files_count', { values: { count: row.count } })}</small></button>{/each}</div>
	{#if error}<div class="sc-error" role="alert">{error}</div>{/if}
	{#if lostFiles || hiddenLostFiles}<div class="lost" role="status"><p>{$_('storage_center.lost_note', { values: { count: lostFiles + hiddenLostFiles } })}{#each whatHelps(files) as key (key)}{' '}{$_(key, { values: { folder: folder ?? $_('storage_center.uploads_folder') } })}{/each}{#if hiddenLostFiles}{' '}{$_('storage_center.lost_hidden', { values: { count: hiddenLostFiles } })}{/if}</p>{#if lostFiles && kind !== LOST}<button type="button" class="w-btn w-btn--sm" onclick={() => (kind = LOST)}>{$_('storage_center.lost_show')}</button>{/if}</div>{/if}
	<section class="sc-panel explorer">
		<header><div><h3>{$_('storage_center.explorer_title')}</h3><p>{$_('storage_center.explorer_help')}</p></div><div class="filters"><input class="w-field" bind:value={query} aria-label={$_('storage_center.search_aria')} placeholder={$_('storage_center.search_placeholder')}/><select class="w-field" bind:value={kind} aria-label={$_('storage_center.type_aria')}><option value="all">{$_('storage_center.all_types')}</option>{#if lostFiles || kind === LOST}<option value={LOST}>{$_('storage_center.lost_type')}</option>{/if}{#each summary as row}<option value={row.kind}>{row.kind}</option>{/each}</select></div></header>
		{#if !loading && !error && listNote.count > 0 && listNote.key !== 'hidden_only'}<p class="no-files" data-note="private-hidden">{$_('storage_center.private_hidden', { values: { count: listNote.count } })}</p>{/if}
		{#if loading}<p class="no-files">{$_('storage_center.reading')}</p>{:else if error && files.length===0}{:else if listNote.key !== 'none'}<p class="no-files" data-note={listNote.key}>{$_({ hidden_only: 'storage_center.private_hidden_only', no_match: 'storage_center.no_match', empty: 'storage_center.empty' }[listNote.key])}</p>{:else}
			<div class="files">{#each visibleFiles as file (file.filename)}<article>
				<div class="file-main"><div class="icon">{file.kind.slice(0,1).toUpperCase()}</div><div><strong>{file.originalName}</strong><span>{file.filename}</span><small>{file.channelId ? $_('storage_center.channel_label', { values: { id: file.channelId } }) : $_('storage_center.no_channel')} · {new Date(file.createdAt).toLocaleString()}</small></div></div>
				<div class="file-size"><strong>{formatBytes(file.size)}</strong><span>{file.kind}</span></div>
				<div class="state"><span class:bad={isDiskProblem(file)}>{$_(storageDiskLabelKey(file))}</span>{#if file.revoked}<span class="bad">{$_('storage_center.revoked')}</span>{/if}</div>
				<div class="actions">{#if !file.revoked && offerRevoke(file)}<button type="button" class="w-btn w-btn--sm" onclick={()=>revoke(file)} disabled={busy===file.filename}>{$_('storage_center.revoke')}</button>{/if}{#if isOwner && file.onDisk}<button type="button" class="w-btn w-btn--sm w-btn--danger" onclick={()=>deleteBytes(file)} disabled={busy===file.filename}>{$_('storage_center.delete_bytes')}</button>{/if}</div>
			</article>{/each}</div>
		{/if}
	</section>
</div>

<style>
	.storage-center {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		color: var(--w-text);
	}
	.meter > div:first-child {
		display: grid;
		gap: 4px;
	}
	.meter :is(span, small) {
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	.meter strong {
		font: 500 calc(28px * var(--w-fs, 1)) / 1.2 var(--w-mono);
		font-variant-numeric: tabular-nums;
	}
	/* The kinds are filters: a row of figures, the chosen one underlined like a tab. */
	.summary {
		display: grid;
		grid-template-columns: repeat(auto-fill, minmax(144px, 1fr));
		gap: 0 16px;
	}
	.summary:not(:empty) {
		padding-bottom: 24px;
	}
	.summary button {
		display: grid;
		gap: 2px;
		padding: 10px 0;
		border: 0;
		border-bottom: 2px solid var(--w-line);
		background: transparent;
		color: var(--w-text);
		text-align: left;
		cursor: pointer;
		transition: border-color var(--w-dur-1) var(--w-ease);
	}
	.summary button:hover {
		border-color: var(--w-line-strong);
	}
	.summary button.active {
		border-color: var(--w-sig);
	}
	.summary span {
		color: var(--w-mute);
		font: var(--w-t-small);
		text-transform: capitalize;
	}
	.summary strong {
		font: 500 calc(17px * var(--w-fs, 1)) / 1.3 var(--w-mono);
	}
	.summary small {
		color: var(--w-faint);
		font: var(--w-t-caption);
	}
	.lost {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: 8px 24px;
		padding: 12px 0 24px;
	}
	.lost p {
		flex: 1 1 280px;
		max-width: 62ch;
		margin: 0;
		color: var(--w-danger);
		font: var(--w-t-ui);
	}
	.explorer header {
		display: flex;
		flex-wrap: wrap;
		align-items: flex-end;
		justify-content: space-between;
		gap: 12px 24px;
	}
	.explorer header > div:first-child {
		flex: 1 1 280px;
		min-width: 0;
	}
	.explorer header p {
		max-width: 62ch;
		margin: 4px 0 0;
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	.filters {
		display: flex;
		flex: 1 1 320px;
		flex-wrap: wrap;
		gap: 8px;
		min-width: 0;
	}
	.filters input {
		flex: 1 1 176px;
		min-width: 0;
	}
	.filters select {
		flex: 0 1 136px;
		min-width: 0;
	}
	.no-files {
		margin: 0;
		padding: 24px 0 8px;
		border-top: var(--w-bw) solid var(--w-line);
		color: var(--w-mute);
		font: var(--w-t-ui);
	}
	.files {
		display: grid;
		border-bottom: var(--w-bw) solid var(--w-line);
	}
	article {
		display: grid;
		grid-template-columns: minmax(0, 3fr) 88px 144px auto;
		align-items: center;
		gap: 16px;
		padding: 10px 0;
		border-top: var(--w-bw) solid var(--w-line);
	}
	.file-main {
		display: flex;
		align-items: center;
		gap: 12px;
		min-width: 0;
	}
	.icon {
		display: grid;
		flex: none;
		place-items: center;
		width: 32px;
		height: 32px;
		border: var(--w-bw) solid var(--w-line);
		border-radius: var(--radius-md);
		color: var(--w-faint);
		font: var(--w-t-mono);
	}
	.file-main > div:last-child {
		display: grid;
		min-width: 0;
	}
	.file-main :is(strong, span, small) {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.file-main strong {
		font: var(--w-t-label);
	}
	.file-main :is(span, small) {
		color: var(--w-faint);
		font: var(--w-t-caption);
	}
	.file-size {
		display: grid;
		text-align: right;
	}
	.file-size strong {
		font: var(--w-t-mono);
	}
	.file-size span {
		color: var(--w-faint);
		font: var(--w-t-caption);
	}
	.state {
		display: flex;
		flex-wrap: wrap;
		gap: 4px 12px;
		color: var(--w-mute);
		font: var(--w-t-caption);
	}
	.state .bad {
		color: var(--w-danger);
	}
	.actions {
		display: flex;
		justify-content: flex-end;
		gap: 8px;
	}
	@media (max-width: 760px) {
		article {
			grid-template-columns: minmax(0, 1fr);
			gap: 8px;
		}
		.file-size {
			text-align: left;
		}
		.actions {
			justify-content: flex-start;
		}
	}
</style>
