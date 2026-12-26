<script lang="ts">
	import { _ } from '$lib/i18n';
	import { getMatchingCommands, type Command } from '$lib/commands';

	export let input: string = '';
	export let isVisible: boolean = false;
	export let selectedIndex: number = 0;
	export let onSelect: (command: Command) => void = () => {};

	$: matchingCommands = getMatchingCommands(input);
	$: if (matchingCommands.length > 0 && selectedIndex >= matchingCommands.length) {
		selectedIndex = 0;
	}

	function handleSelect(command: Command) {
		// Closed first: choosing a command that has choices opens the list again with those.
		isVisible = false;
		selectedIndex = 0;
		onSelect(command);
	}

	function selectUp() {
		if (selectedIndex > 0) {
			selectedIndex--;
		} else {
			selectedIndex = Math.max(0, matchingCommands.length - 1);
		}
	}

	function selectDown() {
		if (selectedIndex < matchingCommands.length - 1) {
			selectedIndex++;
		} else {
			selectedIndex = 0;
		}
	}

	/** The arrows can walk past the edge of the list. */
	function keepInView(node: HTMLElement, chosen: boolean) {
		const update = (now: boolean) => { if (now) node.scrollIntoView({ block: 'nearest' }); };
		update(chosen);
		return { update };
	}

	export function handleKeyDown(key: string) {
		if (!isVisible || matchingCommands.length === 0) return;

		switch (key) {
			case 'ArrowUp':
				selectUp();
				break;
			case 'ArrowDown':
				selectDown();
				break;
			case 'Enter':
				handleSelect(matchingCommands[selectedIndex]);
				return true;
			case 'Escape':
				isVisible = false;
				return true;
		}
		return false;
	}
</script>

{#if isVisible && matchingCommands.length > 0}
	<div class="command-palette" role="listbox" aria-label={$_('chat.compose.commands')}>
		{#each matchingCommands as command, index (command.name)}
			<button
				type="button"
				role="option"
				class:choice={command.choice}
				aria-selected={index === selectedIndex}
				tabindex="-1"
				use:keepInView={index === selectedIndex}
				on:click={() => handleSelect(command)}
			>
				<span class="command">{command.choice ?? `/${command.name}`}</span>
				<span class="does">{command.description}</span>
				{#if command.usage && command.usage !== `/${command.name}`}<span class="usage">{command.usage.replace(`/${command.name}`, '').trim()}</span>{/if}
			</button>
		{/each}
	</div>
{/if}

<style>
	.command-palette {
		position: absolute;
		z-index: var(--z-popover, 500);
		right: 0;
		bottom: calc(100% + 8px);
		left: 0;
		box-sizing: border-box;
		max-height: min(320px, 50dvh);
		padding: 6px;
		overflow-y: auto;
		border: var(--w-bw) solid var(--w-line-strong);
		border-radius: var(--radius-lg);
		background: var(--w-bg);
		box-shadow: var(--w-shadow);
		overscroll-behavior: contain;
	}
	button {
		display: grid;
		grid-template-columns: 11ch minmax(0, 1fr) minmax(0, auto);
		align-items: baseline;
		gap: 12px;
		width: 100%;
		min-height: 34px;
		padding: 7px 10px;
		border: 0;
		border-radius: var(--radius-md);
		background: none;
		color: var(--w-text);
		text-align: left;
		cursor: pointer;
	}
	button.choice {
		grid-template-columns: 17ch minmax(0, 1fr);
	}
	button:hover,
	button[aria-selected='true'] {
		background: var(--w-raise);
	}
	.command {
		font: var(--w-t-mono);
		font-weight: 600;
	}
	[aria-selected='true'] .command {
		color: var(--w-sig);
	}
	.does {
		overflow: hidden;
		color: var(--w-mute);
		font: var(--w-t-small);
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.usage {
		overflow: hidden;
		color: var(--w-faint);
		font: var(--w-t-mono);
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	@media (max-width: 640px) {
		button {
			grid-template-columns: 11ch minmax(0, 1fr);
			min-height: 44px;
		}
		button.choice {
			grid-template-columns: 17ch minmax(0, 1fr);
		}
		.usage {
			display: none;
		}
	}
</style>
