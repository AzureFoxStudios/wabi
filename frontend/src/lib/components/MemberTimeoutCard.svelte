<script lang="ts">
	/**
	 * On a member's profile, for staff above them: whether they are timed out, until when and why,
	 * and one button that ends all of their community timeouts. Shows nothing to anybody else.
	 */
	import { onDestroy, untrack } from 'svelte';
	import { _, currentLocale } from '$lib/i18n';
	import { currentUser, type User } from '$lib/socket';
	import { activeServerUrl } from '$lib/serverUrl';
	import { getAuthToken } from '$lib/authSession';
	import { ensureFreshAccessToken } from '$lib/api/authRefresh';
	import { staffPeerActions } from '$lib/staffPeerActions';
	import { confirmAction } from '$lib/confirm';
	import { formatTimestampForDisplay } from '$lib/displayEnhancements';
	import { canSeeMemberTimeouts, createMemberTimeoutsLoader, summarizeTimeouts, type LiftOutcome, type MemberTimeoutsAnswer, type MemberTimeoutsScope } from '$lib/memberTimeouts';

	let { user }: { user: User } = $props();

	const loader = createMemberTimeoutsLoader(async (scope, path, method) => {
		await ensureFreshAccessToken(scope.server);
		const token = getAuthToken(scope.server);
		if (!token) throw new Error('signed out');
		const response = await fetch(`${scope.server}${path}`, { method, credentials: 'include', headers: { Authorization: `Bearer ${token}` } });
		return { status: response.status, body: await response.json().catch(() => null) };
	});

	const targetId = $derived(user.dbUserId ?? null);
	const visible = $derived(canSeeMemberTimeouts({
		viewerRole: $currentUser?.highestRole,
		viewerAccountId: $currentUser?.dbUserId,
		targetAccountId: targetId,
		targetRole: user.highestRole,
		targetRoles: user.roles,
		adminsOnAdmins: $staffPeerActions.adminsOnAdmins
	}));
	const scope = $derived.by((): MemberTimeoutsScope | null => {
		const accountId = $currentUser?.dbUserId;
		return visible && targetId != null && accountId != null ? { server: $activeServerUrl, accountId, targetId } : null;
	});
	const scopeKey = $derived(scope ? `${scope.server}|${scope.accountId}|${scope.targetId}` : '');

	let answer = $state<MemberTimeoutsAnswer | null>(null);
	let outcome = $state<LiftOutcome | null>(null);
	let ending = $state(false);
	let now = $state(Date.now());
	// The card leaves when the last timeout runs out while the profile is open.
	const clock = setInterval(() => { now = Date.now(); }, 15_000);
	const summary = $derived(answer?.state === 'ready' ? summarizeTimeouts(answer.entries, now) : null);
	const failed = $derived(outcome !== null && outcome.kind !== 'done' && outcome.kind !== 'none');

	$effect(() => {
		void scopeKey;
		untrack(() => {
			answer = null;
			outcome = null;
			ending = false;
			loader.forget();
			void load();
		});
	});
	onDestroy(() => {
		clearInterval(clock);
		loader.forget();
	});

	async function load(): Promise<void> {
		if (!scope) return;
		const next = await loader.load(scope);
		if (!next) return;
		now = Date.now();
		answer = next;
	}

	async function retry(): Promise<void> {
		answer = null;
		await load();
	}

	async function end(): Promise<void> {
		const at = scope;
		if (!at || ending) return;
		const confirmed = await confirmAction({
			title: $_('member_timeout.confirm_title', { values: { handle: user.handle || user.username } }),
			body: $_('member_timeout.scope'),
			confirm: $_('member_timeout.confirm'),
			danger: false
		});
		if (!confirmed || scope?.targetId !== at.targetId || scope.server !== at.server) return;
		ending = true;
		outcome = null;
		const result = await loader.lift(at);
		// Null: another member or server is shown by now.
		if (!result) return;
		ending = false;
		outcome = result;
		await load();
	}
</script>

{#if scope && (summary || outcome || !answer || answer.state === 'error')}
	<section class="timeout-card" class:is-quiet={!summary && !outcome && answer?.state !== 'error'} aria-busy={!answer || ending}>
		{#if summary && answer?.state === 'ready'}
			<h4>{$_('member_timeout.heading')}</h4>
			<p>
				{#if summary.lastUntil === null}
					{$_('member_timeout.until_open')}
				{:else}
					{$_(summary.count === 1 ? 'member_timeout.until' : 'member_timeout.until_many', { values: { count: summary.count, when: formatTimestampForDisplay(summary.lastUntil, 'complete', $currentLocale) } })}
				{/if}
			</p>
			{#each summary.reasons as reason (reason.full)}
				<p class="reason" title={reason.full}>{$_('member_timeout.source_report', { values: { reason: reason.short } })}</p>
			{/each}
			{#if summary.moreReasons > 0}<p class="quiet">{$_('member_timeout.more_reasons', { values: { n: summary.moreReasons } })}</p>{/if}
			{#if summary.hasNoReport}<p>{$_('member_timeout.source_no_report')}</p>{/if}
			{#if answer.canLift}
				<p class="quiet">{$_('member_timeout.scope')}</p>
				<p class="quiet">{$_('member_timeout.not_told')}</p>
				<button type="button" class="w-btn w-btn--sm" disabled={ending} onclick={() => void end()}>{$_(ending ? 'member_timeout.ending' : 'member_timeout.end')}</button>
			{:else}
				<p class="quiet">{$_('member_timeout.cannot_lift')}</p>
			{/if}
		{:else if !answer}
			<p class="quiet">{$_('member_timeout.checking')}</p>
		{:else if answer.state === 'error'}
			<p role="alert">{$_('member_timeout.load_failed')}</p>
			<button type="button" class="w-btn w-btn--sm" onclick={() => void retry()}>{$_('member_timeout.retry')}</button>
		{/if}
		{#if outcome}
			<p role={failed ? 'alert' : 'status'} class:is-error={failed}>
				{outcome.kind === 'done' ? $_('member_timeout.done', { values: { count: outcome.count } }) : $_(outcome.kind === 'none' ? 'member_timeout.done_none' : `member_timeout.${outcome.kind}`)}
			</p>
		{/if}
	</section>
{/if}

<style>
	.timeout-card { display: grid; gap: 6px; min-width: 0; margin-top: 10px; padding: 10px 12px; border: var(--w-bw, 1px) solid var(--w-line-strong); border-radius: calc(10px * var(--w-rs, 1)); background: var(--w-bg2); font: 400 calc(13px * var(--w-fs, 1))/1.45 var(--w-sans); color: var(--w-text); }
	.timeout-card.is-quiet { padding: 0; border: 0; background: none; }
	h4, p { margin: 0; overflow-wrap: anywhere; }
	h4 { font: 600 calc(13px * var(--w-fs, 1)) var(--w-sans); }
	.quiet { color: var(--w-mute); font-size: calc(12px * var(--w-fs, 1)); }
	.reason { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; line-clamp: 2; overflow: hidden; }
	.is-error { color: var(--w-danger); }
	button { justify-self: start; }
	@media (max-width: 640px) { button { justify-self: stretch; min-height: 44px; } }
</style>
