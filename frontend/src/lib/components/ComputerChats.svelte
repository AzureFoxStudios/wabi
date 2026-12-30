<!--
	"Your computer" in the DMs: the T3 Code chats of the signed-in person, who needs them on top.
	Takes the place of the DM list; the chat itself opens beside it (ComputerChatText). Reading only.
-->
<script lang="ts">
	import { onMount, tick } from 'svelte';
	import { _, currentLocale } from '$lib/i18n';
	import { limitName } from '$lib/aiLimits';
	import { groups, type ComputerChat } from '$lib/computerChats';
	import { closeComputer, computerData, computerTrouble, computerView, lookAtComputer, openComputerChat } from '$lib/computerChatsLive';
	import EmptyState from './ui/EmptyState.svelte';
	import Icon from './ui/Icon.svelte';

	let find = $state('');
	let now = $state(Date.now());
	let back: HTMLButtonElement | undefined = $state();
	const data = $derived($computerData);
	const shown = $derived(groups(data.list.chats, find));

	onMount(() => {
		void tick().then(() => back?.focus({ preventScroll: true }));
		const stop = lookAtComputer(), clock = setInterval(() => { now = Date.now(); }, 30_000);
		return () => { stop(); clearInterval(clock); };
	});

	function when(millis: number): string {
		const minutes = Math.round((now - millis) / 60_000);
		if (minutes < 1) return $_('computer_chats.now');
		const say = (value: number, unit: 'minute' | 'hour') => new Intl.NumberFormat($currentLocale || undefined, { style: 'unit', unit, unitDisplay: 'short' }).format(value);
		if (minutes < 60) return say(minutes, 'minute');
		if (minutes < 24 * 60) return say(Math.round(minutes / 60), 'hour');
		return new Date(millis).toLocaleDateString($currentLocale || undefined, { month: 'short', day: 'numeric' });
	}
	const time = (chat: ComputerChat) => (chat.doing === 'working' || chat.doing === 'background' ? $_('computer_chats.now') : when(chat.updatedAtMillis));
	const problem = $derived.by((): { title: string; text: string } | null => {
		const { state, list, lastSeenMillis } = data;
		// Never heard of it in this session of the page: it may be on its way.
		if (list.id === null && state === 'away') return null;
		if (state === 'away') return { title: $_('computer_chats.away_title'), text: lastSeenMillis ? $_('computer_chats.away_text', { values: { when: new Date(lastSeenMillis).toLocaleString($currentLocale || undefined, { dateStyle: 'medium', timeStyle: 'short' }) } }) : $_('computer_chats.away_never') };
		if (state === 'connected') return null;
		return { title: $_(`computer_chats.${state}_title`), text: $_(`computer_chats.${state}_text`) };
	});
</script>

<section class="computer" aria-labelledby="computer-title">
	<header>
		<div class="top">
			<button type="button" class="w-ibtn" bind:this={back} onclick={closeComputer} aria-label={$_('computer_chats.back')}><Icon name="chevLeft" size={18} /></button>
			<h2 id="computer-title">{$_('computer_chats.title')}</h2>
			{#if (data.list.id !== null || data.state === 'paused') && ['connected', 'away', 'paused'].includes(data.state)}
				<span class="state" class:fine={data.state === 'connected'} role="status" title={$_(`computer_chats.${data.state}`)}><span class="dot" class:on={data.state === 'connected'} aria-hidden="true"></span><span class="word">{$_(`computer_chats.${data.state}`)}</span></span>
			{/if}
		</div>
		<label class="w-field w-field--chrome find">
			<Icon name="search" size={16} />
			<input type="search" bind:value={find} placeholder={$_('computer_chats.find')} aria-label={$_('computer_chats.find')} autocomplete="off" spellcheck="false" onkeydown={(event) => { if (event.key === 'Escape' && find) { event.preventDefault(); find = ''; } }} />
		</label>
	</header>

	<div class="scroll">
		{#if data.left.length}
			<p class="left">{$_('computer_chats.left_week')}{#each data.left as { provider, percent } (provider)}<span>{limitName(provider)} <b>{percent}%</b></span>{/each}</p>
		{/if}
		{#if $computerTrouble}<p class="note" role="status">{$_('computer_chats.trouble')}</p>{/if}
		{#if data.list.away.length}<p class="note">{$_('computer_chats.machines_away', { values: { names: data.list.away.join(', ') } })}</p>{/if}
		{#if problem}
			<EmptyState as="p" icon="monitor" title={problem.title} text={problem.text} />
		{:else if !data.list.loaded}
			<p class="note" role="status">{$_('computer_chats.loading')}</p>
		{:else if !data.list.chats.length}
			<EmptyState as="p" icon="monitor" title={$_('computer_chats.empty_title')} text={$_('computer_chats.empty_text')} />
		{:else if !shown.length}
			<EmptyState as="p" icon="search" title={$_('computer_chats.no_match_title')}>
				{#snippet actions()}<button type="button" class="w-btn" onclick={() => { find = ''; }}>{$_('computer_chats.clear')}</button>{/snippet}
			</EmptyState>
		{/if}
		<!-- An older list stays readable while the computer is away; the head says how it is. -->
		<nav aria-label={$_('computer_chats.list_label')}>
			{#each shown as group (group.id)}
				<h3><span>{$_(`computer_chats.${group.id}`)}</span><span>{group.chats.length}</span></h3>
				<ul>
					{#each group.chats as chat (chat.key)}
						<li>
							<button type="button" class="chat" data-chat={chat.key} aria-current={$computerView.chat === chat.key ? 'page' : undefined} onclick={() => openComputerChat(chat.key)}>
								<span class="name">{chat.title}</span>
								<span class="about"><span class="dot" data-doing={chat.doing} aria-hidden="true"></span><span class="doing">{$_(`computer_chats.doing_${chat.doing}`)}{chat.machine ? ` · ${$_('computer_chats.on_machine', { values: { name: chat.machine } })}` : ''}</span><span class="time">{time(chat)}</span></span>
							</button>
						</li>
					{/each}
				</ul>
			{/each}
		</nav>
		{#if data.list.more}<p class="note">{$_('computer_chats.more', { values: { count: data.list.more } })}</p>{/if}
	</div>
</section>

<style>
	.computer { container-type: inline-size; display: flex; flex-direction: column; height: 100%; min-height: 0; background: var(--w-bg); color: var(--w-text); font: var(--w-t-ui); }
	header { flex: none; box-sizing: border-box; min-height: var(--w-mast); padding: 0 12px; border-bottom: var(--w-bw) solid var(--w-line); }
	.top { display: flex; align-items: center; gap: 6px; height: var(--w-head-a); min-width: 0; }
	h2 { flex: 1 1 auto; min-width: 0; margin: 0; overflow: hidden; font: var(--w-t-title); white-space: nowrap; text-overflow: ellipsis; }
	.state { display: flex; flex: none; align-items: center; gap: 6px; color: var(--w-mute); font: var(--w-t-small); }
	/* In the narrow column the name goes first: the green dot says it alone, only trouble keeps its word. */
	@container (max-width: 340px) { .fine .word { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; } }
	.find { cursor: text; }
	.find > input { min-height: 0; height: 100%; padding: 0; border: 0; background: transparent; box-shadow: none; color: var(--w-text); font: inherit; outline: none; appearance: none; }
	.scroll { flex: 1 1 auto; min-height: 0; overflow: hidden auto; padding: 8px 0 16px; }
	.left, .note { display: flex; flex-wrap: wrap; gap: 4px 12px; margin: 0; padding: 6px 20px; color: var(--w-mute); font: var(--w-t-small); }
	.left b { color: var(--w-text); font-variant-numeric: tabular-nums; }
	.scroll > :global(.w-empty) { padding: 24px 20px; }
	h3 { display: flex; justify-content: space-between; margin: 0; padding: 14px 20px 4px; color: var(--w-mute); font: var(--w-t-kicker, var(--w-t-micro)); letter-spacing: 0.06em; text-transform: uppercase; }
	ul { margin: 0; padding: 0 8px; list-style: none; }
	.chat { display: grid; gap: 4px; box-sizing: border-box; width: 100%; min-height: 52px; padding: 8px 12px; border: 0; border-radius: var(--radius-md); background: transparent; color: var(--w-text); font: inherit; text-align: start; cursor: pointer; }
	.chat:hover { background: color-mix(in srgb, var(--w-raise) 70%, transparent); }
	.chat[aria-current] { background: var(--w-raise); }
	.chat:focus-visible { outline: 2px solid var(--w-accent); outline-offset: -2px; }
	:global(:root[data-char='contrast']) .chat:is(:hover, [aria-current]) { box-shadow: inset 0 0 0 1px var(--w-line-strong); }
	.name, .doing { min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
	.name { font: var(--w-t-label); }
	.about { display: flex; align-items: center; gap: 8px; min-width: 0; color: var(--w-mute); font: var(--w-t-small); }
	.doing { flex: 1 1 auto; }
	.time { flex: none; font: var(--w-t-micro); font-variant-numeric: tabular-nums; }
	.dot { flex: none; box-sizing: border-box; width: 8px; height: 8px; border: 1.5px solid var(--w-faint); border-radius: 50%; }
	.dot.on, .dot:is([data-doing='working'], [data-doing='background']) { border-color: var(--w-online); background: var(--w-online); }
	.dot[data-doing='asks'] { border-color: var(--w-warn); background: var(--w-warn); }
	.dot[data-doing='failed'] { border-color: var(--w-danger); background: var(--w-danger); }
	@media (max-width: 768px) { header { padding: 0 16px 8px; } }
	@media (pointer: coarse) { .chat { min-height: 60px; } .find { height: 44px; } header { padding-bottom: 8px; } }
</style>
