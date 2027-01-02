<script lang="ts">
	import { _ } from '$lib/i18n';
	import Icon from '$lib/components/ui/Icon.svelte';
	import { shownUrl } from '$lib/fileLinks/uploadLinkStore';
	import { plannerActor as currentUser } from '$lib/business/personalWorkspace';
	import type { ItemSignature } from '$lib/business/types';
	import PlannerAvatar from './PlannerAvatar.svelte';
	import {
		plannerUserById,
		getPlannerUserColor,
		getPlannerUserAvatarUrl,
		parseAssigneeId
	} from '$lib/business/plannerUsers';

	/**
	 * Sign-off row for planner items (tasks, events, projects, sprints, journal).
	 * Replaces the old mystery "Sign this … with my username" checkbox.
	 *
	 * - Signed state: chips with name + relative time; your own chip is removable.
	 * - Unsigned: a quiet "Add my name" button.
	 * - Legacy items with only `signedBy` render as a single read-only chip
	 *   (no `at` timestamp known, no removal — the legacy field is not authoritative).
	 */
	export let signatures: ItemSignature[] = [];
	/** Legacy single-signer name (read-only display only). */
	export let legacySignedBy: string | undefined = undefined;
	/** Two-way bound draft used by forms before submit. */
	export let draftSignatures: ItemSignature[] = [];
	export let disabled = false;
	export let label = $_('project_modal.names_attached');

	function me(u = $currentUser): { by: string; name: string } | null {
		if (!u) return null;
		const by = u.dbUserId ? String(u.dbUserId) : u.id || '';
		const name = u.username || 'Guest';
		if (!by) return null;
		return { by, name };
	}

	$: allSignatures = [...draftSignatures, ...signatures];
	$: mySigIndex = allSignatures.findIndex((s) => {
		const m = me($currentUser);
		return m ? s.by === m.by : false;
	});

	function sigColor(name: string, by: string, people = $plannerUserById): string {
		const id = parseAssigneeId(by);
		return getPlannerUserColor(people, id);
	}
	function sigAvatarUrl(name: string, by: string, people = $plannerUserById): string | undefined {
		return getPlannerUserAvatarUrl(people, parseAssigneeId(by));
	}

	function relTime(at: number): string {
		const diff = Date.now() - at;
		const mins = Math.floor(diff / 60000);
		if (mins < 1) return $_('sig_row.now');
		if (mins < 60) return $_('sig_row.minutes', { values: { count: mins } });
		const hours = Math.floor(mins / 60);
		if (hours < 24) return $_('sig_row.hours', { values: { count: hours } });
		const days = Math.floor(hours / 24);
		if (days < 7) return $_('sig_row.days', { values: { count: days } });
		return new Date(at).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
	}

	function toggleSign(): void {
		if (disabled) return;
		const m = me();
		if (!m) return;
		if (mySigIndex >= 0) {
			draftSignatures = draftSignatures.filter((s) => s.by !== m.by);
		} else {
			draftSignatures = [...draftSignatures, { by: m.by, name: m.name, at: Date.now() }];
		}
	}
</script>

<div class="sig-row" role="group" aria-label={label}>
	<span class="w-label">{label}</span>
	<div class="sig-chips">
		{#each legacySignedBy && allSignatures.length === 0 ? [{ by: legacySignedBy, name: legacySignedBy, at: 0 }] : allSignatures as sig (sig.by + ':' + sig.at)}
			<span class="sig-chip" title={sig.at ? $_('sig_row.signed_at', { values: { time: new Date(sig.at).toLocaleString() } }) : $_('sig_row.signed_legacy')}>
				<PlannerAvatar name={sig.name} color={sigColor(sig.name, sig.by, $plannerUserById)} src={shownUrl(sigAvatarUrl(sig.name, sig.by, $plannerUserById))} size="xs" />
				<span>{sig.name}</span>
				{#if sig.at}<small>{relTime(sig.at)}</small>{/if}
			</span>
		{/each}
		{#if !disabled}
			<button type="button" class="w-btn w-btn--sm" aria-pressed={mySigIndex >= 0} on:click={toggleSign} title={mySigIndex >= 0 ? $_('sig_row.remove') : $_('sig_row.attach')}>
				<Icon name={mySigIndex >= 0 ? 'check' : 'plus'} />{mySigIndex >= 0 ? $_('sig_row.attached') : $_('sig_row.add')}
			</button>
		{/if}
	</div>
	<p>{$_('sig_row.explain')}</p>
</div>

<style>
	.sig-row {
		display: grid;
		gap: 6px;
	}
	.sig-chips {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 6px 12px;
		min-height: 28px;
	}
	.sig-chip {
		display: inline-flex;
		align-items: center;
		gap: 6px;
		color: var(--w-text);
		font: var(--w-t-small);
	}
	small,
	p {
		color: var(--w-mute);
		font: var(--w-t-caption);
	}
	p {
		margin: 0;
	}
</style>
