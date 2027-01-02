<script lang="ts">
	/**
	 * The key of a bot, right after it was made, and a program that is ready to run with this server's
	 * address and the key in it (`examples/bots`). Below it a line that says when the program is here.
	 */
	import { onMount, untrack } from 'svelte';
	import { _ } from '$lib/i18n';
	import { exampleFile, exampleRun, filledExample, type BotLanguage } from '$lib/botExamples';
	import { copyToClipboard } from '$lib/clipboard';

	let { key, name, server, used, onlook }: {
		key: string;
		name: string;
		server: string;
		/** When the bot was last here; null while that is not known. */
		used: number | null;
		/** Read the list again: it says when the bot was last here. */
		onlook: () => void;
	} = $props();

	const uid = $props.id();
	let language = $state<BotLanguage>('js');
	let copied = $state(''), problem = $state('');
	/** What was used before this key was made does not count. */
	const before = untrack(() => used);
	const here = $derived(used !== null && used !== before);
	const program = $derived(filledExample(language, server, key));

	onMount(() => {
		let looks = 0;
		const clock = setInterval(() => {
			looks += 1;
			// Every 2 seconds for five minutes, then every 20.
			if (!here && !document.hidden && (looks < 150 || looks % 10 === 0)) onlook();
		}, 2000);
		return () => clearInterval(clock);
	});

	async function copy(text: string) {
		try { await copyToClipboard(text); copied = text; problem = ''; }
		catch { problem = $_('pai.err_copy'); }
	}
	function save() {
		const link = document.createElement('a'), url = URL.createObjectURL(new Blob([program], { type: 'text/plain' }));
		link.href = url;
		link.download = exampleFile(language);
		link.click();
		// Some browsers begin to read it only after this.
		setTimeout(() => URL.revokeObjectURL(url), 10_000);
	}
</script>

<section aria-labelledby="{uid}-title">
	<h3 id="{uid}-title">{$_('bots.ready', { values: { name } })}</h3>
	<p>{$_('bots.hears')}</p>
	<label>{$_('bots.key')}
		<span class="line"><input class="w-field" readonly value={key} onfocus={(event) => event.currentTarget.select()} /><button type="button" class="w-btn" onclick={() => void copy(key)}>{$_(copied === key ? 'pai.copied' : 'bots.copy_key')}</button></span>
	</label>
	<p>{$_('bots.key_hint', { values: { name } })}</p>
	<div class="line" role="group" aria-label={$_('bots.language')}>
		<button type="button" class="w-btn" aria-pressed={language === 'js'} onclick={() => (language = 'js')}>JavaScript</button>
		<button type="button" class="w-btn" aria-pressed={language === 'py'} onclick={() => (language = 'py')}>Python</button>
	</div>
	<p>{$_('bots.run', { values: { file: exampleFile(language), run: exampleRun(language), name } })}</p>
	<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
	<pre tabindex="0" aria-label={exampleFile(language)}>{program}</pre>
	<div class="line">
		<button type="button" class="w-btn w-btn--primary" onclick={save}>{$_('bots.save', { values: { file: exampleFile(language) } })}</button>
		<button type="button" class="w-btn" onclick={() => void copy(program)}>{$_(copied === program ? 'pai.copied' : 'bots.copy_program')}</button>
	</div>
	{#if problem}<p class="problem" role="alert">{problem}</p>{/if}
	<p class="live" class:here role="status"><i class="w-dot w-dot--{here ? 'ok' : 'off'}" aria-hidden="true"></i>{$_(here ? 'bots.here' : 'bots.waiting')}</p>
</section>

<style>
	section { display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; }
	/* The class of the panel's headings weighs more without this. */
	section h3 { margin: 0; color: var(--w-text); font: var(--w-t-label); }
	p { margin: 0; color: var(--w-mute); font: var(--w-t-small); overflow-wrap: anywhere; text-wrap: pretty; }
	label { display: grid; gap: 6px; font: var(--w-t-label); }
	.line { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
	.line input { flex: 0 1 26rem; min-width: 0; font-family: var(--w-mono); }
	button[aria-pressed='true'] { border-color: var(--w-sig); background: var(--w-raise); }
	pre { max-height: 20rem; margin: 0; padding: 12px 14px; overflow: auto; border: var(--w-bw) solid var(--w-line); border-radius: var(--radius-md); background: var(--w-sink); color: var(--w-text); font: 400 calc(12px * var(--w-fs, 1))/1.5 var(--w-mono); tab-size: 2; }
	pre:focus-visible { outline: 2px solid var(--w-accent); outline-offset: 2px; }
	.problem { color: var(--w-danger); }
	.live { display: flex; align-items: baseline; gap: 9px; }
	.here { color: var(--w-text); }
	@media (max-width: 640px) { .line > button { min-height: 44px; } .line input { flex: 1 1 100%; } }
</style>
