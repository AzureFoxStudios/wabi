<script lang="ts">
	/** What one AI of this member did, read when it is opened (Settings › My AI). */
	import { _, currentLocale } from '$lib/i18n';
	import { readMyAiLog, type MyAiAnswer, type MyAiLogLine } from '$lib/myAi';
	import { channels } from '$lib/socket';
	import Icon from '../ui/Icon.svelte';

	const SHOWN = 100;
	let { botUserId, me, scope }: {
		botUserId: number;
		me: number | null;
		scope: () => { send: (path: string, body?: object, proof?: string) => Promise<MyAiAnswer | null> };
	} = $props();

	const uid = $props.id();
	let open = $state(false);
	let lines = $state.raw<MyAiLogLine[] | null>(null);
	let problem = $state<'part_failed' | 'part_old' | null>(null);
	let ticket = 0;

	async function load(): Promise<void> {
		const mine = ++ticket;
		lines = null;
		problem = null;
		const answer = await scope().send(`audit?botUserId=${botUserId}&limit=${SHOWN}`);
		if (!answer || mine !== ticket) return;
		lines = answer.kind === 'ok' ? readMyAiLog(answer.data)?.lines ?? null : null;
		if (!lines) problem = answer.kind === 'old' ? 'part_old' : 'part_failed';
	}
	function toggle(): void {
		open = !open;
		if (open) void load();
	}
	const time = (micros: number) => new Date(micros / 1000).toLocaleString($currentLocale || undefined, { dateStyle: 'medium', timeStyle: 'short' });
	/** The server names only rooms this member can open; the app knows their names. */
	function where(line: MyAiLogLine): string {
		if (line.place) return $_(`my_ai.log_${line.place}`);
		if (!line.room) return '';
		const room = $channels.find((channel) => channel.id === line.room);
		return room ? `#${room.name}` : $_('my_ai.log_unknown_room');
	}
</script>

<div class="log">
	<button type="button" class="w-disclosure" aria-expanded={open} aria-controls="{uid}-body" onclick={toggle}><Icon name="chevRight" size={16} />{$_(open ? 'my_ai.log_hide' : 'my_ai.log_show')}</button>
	<div id="{uid}-body" hidden={!open}>
		{#if open}
			{#if problem}<p class="is-error" role="alert">{$_(`my_ai.${problem}`)}{#if problem === 'part_failed'} <button type="button" class="w-btn w-btn--quiet w-btn--sm" onclick={() => void load()}>{$_('my_ai.retry')}</button>{/if}</p>
			{:else if !lines}<p role="status">{$_('my_ai.log_loading')}</p>
			{:else if !lines.length}<p>{$_('my_ai.log_empty')}</p>
			{:else}
				<p>{$_('my_ai.log_hint', { values: { count: SHOWN } })}</p>
				<!-- svelte-ignore a11y_no_noninteractive_tabindex -- a list that scrolls has to be reachable with the keyboard -->
				<ol tabindex="0" aria-label={$_('my_ai.log_title')}>
					{#each lines as line, index (index)}
						<li>
							<time datetime={new Date(line.at / 1000).toISOString()}>{time(line.at)}</time>
							<span>
								{$_(`my_ai.did_${line.key}`, { values: { event: line.other } })}{#if where(line)}{' · '}<bdi>{where(line)}</bdi>{/if}{#if line.by !== null}{' · '}{$_(line.by === me ? 'my_ai.log_by_you' : 'my_ai.log_by_owner')}{/if}
								{#if line.reason}<small>{line.reason}</small>{/if}
							</span>
						</li>
					{/each}
				</ol>
			{/if}
		{/if}
	</div>
</div>

<style>
	.log { display: grid; min-width: 0; }
	.log > .w-disclosure { padding: 0; }
	p { margin: 0 0 12px; color: var(--w-mute); font: var(--w-t-small); overflow-wrap: anywhere; }
	p.is-error { color: var(--w-danger); }
	ol { max-height: 22rem; margin: 0 0 8px; padding: 0; overflow-y: auto; list-style: none; border-block: var(--w-bw) solid var(--w-line); }
	ol:focus-visible { outline: 2px solid var(--w-accent); outline-offset: 2px; }
	li { display: grid; grid-template-columns: 11.5rem minmax(0, 1fr); gap: 2px 16px; padding: 8px 0; font: var(--w-t-small); }
	li + li { border-top: var(--w-bw) solid var(--w-line); }
	li span { min-width: 0; color: var(--w-text); overflow-wrap: anywhere; }
	time, small { color: var(--w-mute); font: inherit; }
	small { display: block; }
	@media (max-width: 640px) {
		li { grid-template-columns: minmax(0, 1fr); }
	}
</style>
