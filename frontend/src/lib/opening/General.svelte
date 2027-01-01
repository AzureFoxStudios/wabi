<!--
	The room #general, as Wabi shows it. The whole talk is there from the start. Only where motion is
	welcome does yesterday's line go out, its 24 hours are over, and do the last lines arrive one after the
	other, once, when somebody looks; then they stay.
-->
<script lang="ts">
	import { onMount } from 'svelte';
	import { _ } from '$lib/i18n';
	import Icon from '$lib/components/ui/Icon.svelte';
	import type { IconName } from '$lib/components/ui/icons';
	import { clockwork, CREW, watchSight, type Who } from './crew';
	import Face from './Face.svelte';
	import Line from './Line.svelte';
	import { motion } from './motion.svelte';

	let { at }: { at: (hour: number, minute: number) => string } = $props();

	const TALK: { who: Who; minute: number; says: string; role?: string; to?: number; marks?: { emoji: string; count: number; mine?: boolean }[] }[] = [
		{ who: 'nora', minute: 47, says: 'opening_story.general_1', role: 'opening_story.mod' },
		{ who: 'leo', minute: 47, says: 'opening_story.general_2' },
		{ who: 'sofia', minute: 48, says: 'opening_story.general_3', marks: [{ emoji: '😂', count: 4 }] },
		{ who: 'theo', minute: 51, says: 'opening_story.general_4' },
		{ who: 'jun', minute: 51, says: 'opening_story.general_5' },
		{ who: 'amara', minute: 52, says: 'opening_story.general_6', to: 3, marks: [{ emoji: '💀', count: 2, mine: true }, { emoji: '🔊', count: 1 }] },
		{ who: 'mira', minute: 52, says: 'opening_story.general_7', role: 'opening_story.owner' }
	];
	const ROOMS: [icon: IconName, name: string][] = [['megaphone', 'opening_story.room_news'], ['hash', 'opening_story.room_general'], ['hash', 'opening_story.room_games']];
	const GAME: [icon: IconName, name: string][] = [['hash', 'opening_story.room_art'], ['book', 'opening_story.room_handbook'], ['image', 'opening_story.room_sketches']];

	let log: HTMLElement;
	let seen = $state(false);
	/** How far the evening is. All of it, unless it is being played. */
	let lines = $state(4);
	let marks = $state(0);
	let yesterday = $state(true);
	let typing = $state<number | null>(null);
	let amaraIsIn = $state(false);
	let leoTypes = $state(false);
	let over = $state(false);
	let talks = $state<Who | null>('mira');
	const whole = $derived(over || !motion.runs);
	const inTheLoudRoom: Who[] = $derived(whole || amaraIsIn ? ['mira', 'amara'] : ['mira']);

	const arrives = (line: number) => () => { typing = null; lines = line + 1; };
	const evening = clockwork([
		[900, () => (yesterday = false)],
		[1100, () => (typing = 4)], [1500, arrives(4)],
		[800, () => (typing = 5)], [2000, arrives(5)], [900, () => (marks = 1)], [700, () => (marks = 2)],
		[600, () => (typing = 6)], [1400, arrives(6)],
		[1300, () => (amaraIsIn = true)], [200, () => (over = true)]
	], false);
	/** Somebody always talks, and Leo writes something and thinks better of it. */
	const voices = clockwork([[2600, () => (talks = null)], [700, () => (talks = 'amara')], [1900, () => (talks = 'mira')], [2400, () => (talks = null)], [1100, () => (talks = 'amara')]]);
	const leo = clockwork([[7000, () => (leoTypes = over)], [2600, () => (leoTypes = false)]]);

	onMount(() => watchSight(log, (now) => (seen = now)));
	$effect(() => {
		const all = [evening, voices, leo];
		if (seen && motion.runs) for (const one of all) one.go();
		return () => { for (const one of all) one.stop(); };
	});
</script>

<div class="window">
	<div class="rooms" aria-hidden="true">
		<p class="server"><span class="mark"></span>Night Crew</p>
		<p class="cap">{$_('opening_story.channels')}</p>
		{#each ROOMS as [icon, name], at (name)}<p class="room" class:open={at === 1} class:brushed={at === 1}><Icon name={icon} size={16} />{$_(name)}</p>{/each}
		<p class="cap">{$_('opening_story.folder_game')}</p>
		<p class="room"><Icon name="columns" size={16} />Driftwood</p>
		{#each GAME as [icon, name] (name)}<p class="room"><Icon name={icon} size={16} />{$_(name)}</p>{/each}
		<p class="cap">{$_('opening_story.folder_talk')}</p>
		<p class="room"><Icon name="voice" size={16} />{$_('opening_story.room_lounge')}</p>
		<p class="room"><Icon name="voice" size={16} />{$_('opening_story.room_loud')}<em></em><small>{inTheLoudRoom.length}</small></p>
		{#each inTheLoudRoom as who (who)}<p class="who"><Face {who} size={22} talks={talks === who} />{CREW[who].name}<Icon name="mic" size={14} /></p>{/each}
		<p class="me"><Face who="theo" />{CREW.theo.name}<Icon name="mic" size={16} /></p>
	</div>

	<div class="stage">
		<div class="head" aria-hidden="true">
			<p class="title"><span><i>#</i>{$_('opening_story.room_general')}</span><small>{$_('opening_story.topic')}</small><span class="view">{$_('opening_story.tab_chat')}<Icon name="chevDown" size={14} /></span></p>
			<p class="tabs"><span>{$_('opening_story.tab_chat')}</span><span>{$_('opening_story.tab_files')}</span><span>{$_('opening_story.tab_calls')}</span><span>{$_('opening_story.tab_notes')}</span></p>
			<p class="strip"><Icon name="voice" size={16} />{$_('opening_story.room_loud')}<em></em>{#each inTheLoudRoom as who (who)}<Face {who} size={26} talks={talks === who} />{/each}</p>
		</div>
		<ul class="log times" bind:this={log}>
			{#if motion.welcome}<Line who="leo" time={$_('opening_story.yesterday')} says={$_('opening_story.general_0')} waits={whole || !yesterday} quiet />{/if}
			{#each TALK as line, index (index)}
				<Line
					who={line.who}
					time={at(20, line.minute)}
					says={$_(line.says)}
					role={line.role && $_(line.role)}
					to={line.to === undefined ? undefined : { who: TALK[line.to].who, says: $_(TALK[line.to].says) }}
					marks={line.marks?.map((mark, place) => ({ ...mark, waits: index > 3 && !whole && place >= marks }))}
					types={!whole && typing === index}
					waits={!whole && index >= lines && typing !== index}
				/>
			{/each}
		</ul>
		<div class="write" aria-hidden="true">
			<p class="typing">{#if leoTypes && whole && motion.runs}{$_('opening_story.typing', { values: { name: CREW.leo.name } })}{/if}</p>
			<p class="box">{$_('opening_story.write', { values: { room: $_('opening_story.room_general') } })}<Icon name="clip" size={18} /><span><Icon name="send" size={16} /></span></p>
			<p class="policy"><b>{$_('opening_story.readable')}</b> {$_('opening_story.operator_reads')} <span>{$_('opening_story.kept')}</span></p>
		</div>
	</div>
</div>

<style>
	.window {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
	}
	.rooms {
		display: none;
		background: var(--w-bg2);
	}
	em {
		width: 6px;
		height: 6px;
		border-radius: 50%;
		background: var(--w-online);
	}
	.server {
		display: flex;
		align-items: center;
		gap: 12px;
		height: 60px;
		margin-bottom: 6px;
		padding: 0 18px;
		border-bottom: 1px solid var(--w-line);
		font: var(--w-t-heading);
	}
	.mark {
		width: 24px;
		height: 24px;
		background: var(--w-accent);
		-webkit-mask: url('/wabi-mark.webp') center / contain no-repeat;
		mask: url('/wabi-mark.webp') center / contain no-repeat;
	}
	.cap {
		padding: 10px 18px 4px;
		color: var(--w-mute);
		font: 500 11px / 16px var(--w-mono);
		letter-spacing: 0.1em;
		text-transform: uppercase;
	}
	.room {
		display: flex;
		align-items: center;
		gap: 11px;
		height: 31px;
		margin: 0 8px;
		padding: 0 10px;
		color: var(--w-mute);
		font: 400 15px / 20px var(--w-sans);
	}
	.room small {
		margin-left: auto;
		font: var(--w-t-mono);
	}
	.room em {
		margin-left: -4px;
	}
	.open {
		color: var(--w-text);
		font-weight: 500;
	}
	.open > :global(svg) {
		color: var(--w-accent);
	}
	.who {
		display: flex;
		align-items: center;
		gap: 11px;
		height: 33px;
		padding: 0 18px 0 43px;
		color: var(--w-mute);
		font: var(--w-t-ui);
	}
	.who > :global(svg),
	.me > :global(svg) {
		margin-left: auto;
	}
	.me {
		display: flex;
		align-items: center;
		gap: 12px;
		height: 64px;
		margin-top: auto;
		padding: 0 18px;
		border-top: 1px solid var(--w-line);
		font: var(--w-t-label);
	}
	.me > :global(svg) {
		color: var(--w-mute);
	}

	.stage {
		display: flex;
		flex-direction: column;
		min-width: 0;
	}
	.head {
		border-bottom: 1px solid var(--w-line);
	}
	.title {
		display: flex;
		align-items: center;
		gap: 12px;
		height: 54px;
		padding: 0 16px;
		font: var(--w-t-title);
	}
	.title i {
		color: var(--w-accent);
		font-style: normal;
	}
	.title small {
		display: none;
		overflow: hidden;
		color: var(--w-mute);
		font: var(--w-t-ui);
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.view {
		display: flex;
		align-items: center;
		gap: 8px;
		height: 32px;
		margin-left: auto;
		padding: 0 10px;
		border: 1px solid var(--w-line-strong);
		border-radius: 6px;
		font: var(--w-t-label);
	}
	.tabs {
		display: none;
	}
	.strip {
		display: flex;
		align-items: center;
		gap: 10px;
		height: 46px;
		padding: 0 16px;
		border-top: 1px solid var(--w-line);
		background: var(--w-bg2);
		font: var(--w-t-label);
	}
	.strip > :global(svg) {
		color: var(--w-accent);
	}
	.strip em {
		margin-right: auto;
	}
	.log {
		flex: 1;
		display: flex;
		flex-direction: column;
		justify-content: flex-end;
		padding: 18px 16px 4px;
	}
	.write {
		padding: 0 12px 14px;
	}
	.typing {
		min-height: 24px;
		padding-left: 6px;
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	.box {
		display: flex;
		align-items: center;
		gap: 12px;
		height: 46px;
		padding: 0 5px 0 14px;
		border: 1px solid var(--w-line-strong);
		border-radius: 8px;
		background: var(--w-bg2);
		color: var(--w-mute);
		font: var(--w-t-ui);
	}
	.box > :global(svg) {
		margin-left: auto;
	}
	.box > span {
		display: grid;
		place-items: center;
		width: 34px;
		height: 34px;
		border: 1px solid var(--w-line);
		border-radius: 6px;
	}
	.policy {
		padding: 7px 6px 0;
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	.policy b {
		color: var(--w-text);
		font-weight: 500;
	}
	.policy span {
		display: inline-block;
		margin-left: 4px;
		padding: 1px 8px;
		border: 1px solid var(--w-line-strong);
		border-radius: 5px;
		color: var(--w-text);
		white-space: nowrap;
	}
	/* It takes its leave slowly. */
	.log > :global(li:first-child) {
		transition-duration: 1.4s;
	}

	@media (min-width: 760px) {
		.window {
			grid-template-columns: 226px minmax(0, 1fr);
			min-height: 620px;
		}
		.rooms {
			display: flex;
			flex-direction: column;
			border-right: 1px solid var(--w-line);
		}
		.strip,
		.view {
			display: none;
		}
		.title {
			height: 60px;
			padding: 0 24px;
		}
		.title small {
			display: block;
		}
		.tabs {
			display: flex;
			gap: 26px;
			height: 34px;
			padding: 0 24px;
			color: var(--w-mute);
			font: var(--w-t-ui);
		}
		.tabs span:first-child {
			border-bottom: 2px solid var(--w-accent);
			color: var(--w-text);
			font-weight: 500;
		}
		.log {
			padding: 24px 24px 6px 96px;
		}
		.write {
			padding: 0 24px 16px 96px;
		}
	}
</style>
