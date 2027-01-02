<!-- It stands: a link for the first guest, and the codes for the day the password is lost. -->
<script lang="ts">
	import { onMount, tick } from 'svelte';
	import { _ } from '$lib/i18n';
	import { ensureFreshAccessToken } from '$lib/api/authRefresh';
	import { requestStepupToken } from '$lib/api/stepup';
	import { getAuthToken } from '$lib/authSession';
	import { copyToClipboard } from '$lib/clipboard';
	import { canShareServerAddress, createInviteLink, withdrawUnanswered } from '$lib/inviteLink';
	import { inGroups, makeRecoveryCodes } from '$lib/recoveryCodes';
	import { saveToComputer } from '$lib/workspaces/fileExport';
	import { noAnswer } from '$lib/signingIn';
	import { lacking, type Plan } from './plan';

	let { server, plan, password, oninvited }: { server: string; plan: Plan; /** Empty after a reload: then the codes wait in Wabi. */ password: string; oninvited: () => void } = $props();
	const answers = $derived(plan.answers), missing = $derived(lacking(plan));

	const DAYS = 7;
	// svelte-ignore state_referenced_locally
	const shareable = canShareServerAddress(server);
	let link = $state('');
	let linkState = $state<'asked' | 'making' | 'made' | 'failed'>('making');
	/** When a link was asked for whose answer never came. */
	let unanswered = 0;
	let codes = $state.raw<string[]>([]);
	let codesState = $state<'closed' | 'making' | 'open'>('closed');
	let problem = $state('');
	let copied = $state('');
	let sheet = $state<HTMLElement | null>(null);

	async function token(): Promise<string> {
		await ensureFreshAccessToken(server).catch(() => undefined);
		return getAuthToken(server) ?? '';
	}
	async function makeLink(): Promise<void> {
		if (link) return;
		linkState = 'making';
		const key = await token(), at = Date.now();
		if (unanswered) await withdrawUnanswered(server, key, unanswered, DAYS * 24);
		try { link = (await createInviteLink(server, key, fetch, DAYS * 24)).link; linkState = 'made'; unanswered = 0; oninvited(); }
		catch (error) { linkState = 'failed'; unanswered = noAnswer(error) || (error as Error)?.name === 'TimeoutError' ? at : 0; }
	}
	async function showCodes(): Promise<void> {
		codesState = 'making'; problem = '';
		const made = await makeRecoveryCodes({ server, token: await token() }, password, requestStepupToken);
		if (made.outcome !== 'done') { codesState = 'closed'; problem = $_('first_steps.codes_failed'); return; }
		codes = made.codes.map(inGroups);
		codesState = 'open';
		await tick();
		sheet?.focus();
	}
	async function copy(what: 'link' | 'codes', text: string): Promise<void> {
		problem = '';
		try { await copyToClipboard(text); copied = what; }
		catch { problem = $_('first_steps.copy_failed'); }
	}
	async function save(): Promise<void> {
		problem = '';
		const text = [$_('first_steps.codes_file', { values: { server } }), '', ...codes, '', $_('first_steps.codes_how')].join('\r\n');
		const end = await saveToComputer('wabi-recovery-codes.txt', new Blob([`${text}\r\n`], { type: 'text/plain;charset=utf-8' })).catch(() => 'error' as const);
		if (end === 'error') problem = $_('first_steps.codes_not_saved');
		else if (end !== 'cancelled') copied = 'file';
	}
	onMount(() => { if (answers.door !== 'invite' || !shareable) return; if (plan.invited) linkState = 'asked'; else void makeLink(); });
</script>

{#snippet toCopy(text: string)}
	<div class="copy"><code translate="no">{text}</code><button type="button" class="w-btn w-btn--sm" onclick={() => void copy('link', text)}>{$_(copied === 'link' ? 'first_steps.copied' : 'first_steps.copy')}</button></div>
{/snippet}

<h1 tabindex="-1">{$_(missing.length ? 'first_steps.ready_title_left' : 'first_steps.ready_title', { values: { name: answers.place.trim() } })}</h1>
<p class="sub">{$_(missing.length ? 'first_steps.ready_text_left' : password ? 'first_steps.ready_text' : 'first_steps.ready_text_short')}</p>
{#if missing.length}
	<section>
		<h2>{$_('first_steps.lacks')}</h2>
		<ul>{#each missing as work (work)}<li>{$_(`first_steps.lacks_${work}`)}</li>{/each}</ul>
	</section>
{/if}
<section>
	<h2>{$_(answers.door === 'closed' ? 'first_steps.ready_closed' : 'first_steps.ready_bring')}</h2>
	{#if answers.door === 'closed'}<p>{$_('first_steps.ready_closed_text')}</p>
	{:else if !shareable}<p>{$_('first_steps.ready_not_yet', { values: { server } })}</p>
	{:else if answers.door === 'open'}<p>{$_('first_steps.ready_open_text')}</p>{@render toCopy(server)}
	{:else if linkState === 'asked'}<p>{$_('first_steps.link_asked')}</p><button type="button" class="w-btn w-btn--sm" onclick={() => void makeLink()}>{$_('first_steps.link_make')}</button>
	{:else if linkState === 'failed'}<p>{$_('first_steps.link_failed')}</p><button type="button" class="w-btn w-btn--sm" onclick={() => void makeLink()}>{$_('first_steps.again')}</button>
	{:else}<p>{$_('first_steps.link_text', { values: { days: DAYS } })}</p>{@render toCopy(linkState === 'made' ? link : '…')}{/if}
</section>
{#if password}
	<section>
		<h2>{$_('first_steps.codes_title')}</h2>
		<p>{$_('first_steps.codes_text')}</p>
		{#if codesState === 'open'}
			<div tabindex="-1" bind:this={sheet} role="group" aria-label={$_('first_steps.codes_title')}>
				<p class="once">{$_('first_steps.codes_once')}</p>
				<ol>{#each codes as code (code)}<li><code translate="no">{code}</code></li>{/each}</ol>
				<div class="buttons">
					<button type="button" class="w-btn w-btn--sm" onclick={() => void save()}>{$_(copied === 'file' ? 'first_steps.codes_saved' : 'first_steps.codes_save')}</button>
					<button type="button" class="w-btn w-btn--sm" onclick={() => void copy('codes', codes.join('\n'))}>{$_(copied === 'codes' ? 'first_steps.copied' : 'first_steps.copy')}</button>
				</div>
			</div>
		{:else}<button type="button" class="w-btn w-btn--sm" disabled={codesState === 'making'} onclick={() => void showCodes()}>{$_('first_steps.codes_show')}</button>{/if}
	</section>
{/if}
<p class="sr-only" role="status">{copied ? $_(copied === 'file' ? 'first_steps.codes_saved' : 'first_steps.copied') : ''}</p>
<div role="alert">{#if problem}<p class="wrong">{problem}</p>{/if}</div>

<style>
	section { display: grid; grid-template-columns: minmax(0, 1fr); justify-items: start; gap: 8px; box-sizing: border-box; max-width: 560px; margin-bottom: 12px; padding: 14px 16px; border: 1px solid var(--w-line); border-radius: var(--radius-md); background: var(--w-raise); }
	h2 { margin: 0; font: 500 calc(15px * var(--w-fs, 1)) / 1.5 var(--w-sans); }
	section p { max-width: 58ch; margin: 0; color: var(--w-mute); overflow-wrap: anywhere; text-wrap: pretty; }
	.copy { display: flex; align-items: center; gap: 8px; box-sizing: border-box; width: 100%; padding: 6px 6px 6px 12px; border: 1px solid var(--w-line); border-radius: var(--radius-sm); background: var(--w-sink); }
	.copy code { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
	code { font: 400 calc(13.5px * var(--w-fs, 1)) / 1.5 var(--w-mono); user-select: all; }
	[role='group'] { display: grid; gap: 10px; outline: 0; }
	.once { color: var(--w-text); }
	ul { display: grid; gap: 6px; margin: 0; padding-left: 1.2em; color: var(--w-mute); }
	ol { display: grid; gap: 6px; margin: 0; padding-left: 1.7em; color: var(--w-mute); }
	ol code { color: var(--w-text); overflow-wrap: anywhere; }
	.buttons { display: flex; flex-wrap: wrap; gap: 8px; }
	.wrong { color: var(--w-danger); }
</style>
