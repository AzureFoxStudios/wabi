<script lang="ts">
	/**
	 * Building a community from a blueprint, for the owner: fill in the form, or open a file or an AI's
	 * answer; look at what it makes and who may open it; change single parts; then build. The server
	 * checks, shows and builds (`$lib/api/communitySetup`). This screen decides nothing about access.
	 */
	import { _ } from '$lib/i18n';
	import { get } from 'svelte/store';
	import { activeServerUrl } from '$lib/serverUrl';
	import { applySetup, abandonSetup, previewSetup, resumeSetup, setupStatus, listedRoleNames, SetupError, type SetupPreview, type SetupRemark, type SetupStatus } from '$lib/api/communitySetup';
	import { blueprintFromForm, blueprintPrompt, emptyForm, FORM_EXAMPLES, readBlueprintText, ROOM_KINDS, type Access, type Blueprint, type CommunityForm, type FormRoom } from '$lib/communityBlueprint';
	import { askTemplate, blueprintFromDiscord, DiscordTemplateError, keepChanges, sameTemplate, type DiscordTemplate, type FromDiscord } from '$lib/communityFromDiscord';
	import { confirmAction } from '$lib/confirm';
	import { copyToClipboard } from '$lib/shareToChannel';
	import { retentionTitle } from '$lib/privacy/privacyState';
	import Notice from '../ui/Notice.svelte';

	let { heading = true, ondirtychange, onbuilt }: {
		/** The first-time set-up has a heading of its own. */
		heading?: boolean;
		/** A plan is on the screen that was not built yet. */
		ondirtychange?: (dirty: boolean) => void;
		onbuilt?: () => void;
	} = $props();

	const server = get(activeServerUrl);
	const uid = $props.id();
	const roomKinds = ROOM_KINDS.filter((kind) => kind !== 'folder');

	let way = $state<'form' | 'text' | 'discord'>('form');
	let form = $state<CommunityForm>(emptyForm());
	let text = $state('');
	let description = $state('');
	let copied = $state(false);
	let blueprint = $state<Blueprint | null>(null);
	let shown = $state.raw<SetupPreview | null>(null);
	/** Changed since the server showed it: build waits for a new look. */
	let stale = $state(false);
	/** Changed by hand: another plan does not take its place without a question. */
	let touched = $state(false);
	let busy = $state('');
	let failure = $state('');
	let problems = $state.raw<SetupRemark[]>([]);
	let built = $state.raw<{ rooms: number; roles: number } | null>(null);
	let waiting = $state.raw<SetupStatus | null>(null);
	/** Moving in from Discord: what it answered, kept while the owner tries the two choices. */
	let link = $state('');
	let template = $state.raw<DiscordTemplate | null>(null);
	let moved = $state.raw<FromDiscord | null>(null);
	let everybody = $state('');
	let withIdle = $state(true);
	/** The answers the plan on the screen was made with. */
	let answered = { everybody: '', withIdle: true };
	let note = $state('');

	const hasUnfinished = $derived(!!waiting && !waiting.working && (!!waiting.running || waiting.closedRooms > 0));

	$effect(() => { ondirtychange?.(!!blueprint); });

	async function refreshStatus() {
		try { waiting = await setupStatus(server); } catch { waiting = null; }
	}
	void refreshStatus();

	/** One thing at a time; what the server refuses is shown with its places. */
	async function during(name: string, work: () => Promise<void>) {
		if (busy) return;
		busy = name; failure = ''; problems = [];
		try { await work(); } catch (cause) {
			failure = (cause instanceof SetupError && cause.message) || $_('community_setup.failed');
			problems = cause instanceof SetupError ? cause.problems : [];
		} finally { busy = ''; }
	}

	const look = (plan: Blueprint) => during('look', async () => {
		built = null;
		shown = await previewSetup(server, plan);
		// The server takes a plan without roles; the lists here want one.
		blueprint = { ...plan, roles: plan.roles ?? [] };
		stale = false;
	});
	/** Whether the plan on the screen may go. */
	const mayReplace = async () => !blueprint || !touched || confirmAction({
		title: $_('community_setup.replace'), body: $_('community_setup.replace_hint'), confirm: $_('community_setup.replace_yes'), cancel: $_('community_setup.replace_no')
	});
	/** Another plan in place of the one that is there, which stays when the server refuses. */
	async function lookAnew(plan: Blueprint) {
		if (busy || !(await mayReplace())) return;
		await look(plan);
		if (!failure) { moved = null; touched = false; }
	}
	const lookAtForm = () => lookAnew(blueprintFromForm($state.snapshot(form) as CommunityForm));
	function lookAtText() {
		let plan: unknown;
		try { plan = readBlueprintText(text); } catch { failure = $_('community_setup.not_json'); problems = []; return; }
		void lookAnew(plan as Blueprint);
	}
	/** `ask`: the button. Without it one of the two questions was answered, and Discord is not asked again. */
	const lookAtDiscord = (ask: boolean) => during('look', async () => {
		built = null;
		let from = template;
		if (ask || !from) {
			try { from = await askTemplate(link); } catch (cause) {
				failure = $_(`community_setup.discord_${cause instanceof DiscordTemplateError ? cause.why : 'strange'}`);
				return;
			}
		}
		// The same template again: the plan goes on with what was changed in it.
		const same = template !== null && moved !== null && sameTemplate(template, from);
		if (!same && !(await mayReplace())) return;
		let taken: string[];
		try { taken = await listedRoleNames(server); } catch (cause) {
			if (same) ({ everybody, withIdle } = answered);
			throw cause;
		}
		if (!same) { everybody = ''; withIdle = true; touched = false; }
		const next = blueprintFromDiscord(from, { everybody, idle: withIdle, taken });
		blueprint = same && moved && blueprint ? keepChanges(moved.blueprint, $state.snapshot(blueprint) as Blueprint, next.blueprint, next.common) : next.blueprint;
		template = from; moved = next; answered = { everybody, withIdle };
		// Until the server has seen it, nothing can be built. Rooms on the screen stay there when it does not answer.
		stale = true;
		if (!same) shown = null;
		shown = await previewSetup(server, $state.snapshot(blueprint) as Blueprint);
		stale = false;
	});
	async function copyNote() {
		try { await copyToClipboard(note); copied = true; } catch { failure = $_('community_setup.copy_failed'); }
	}
	async function openFile(event: Event) {
		const input = event.currentTarget as HTMLInputElement;
		const file = input.files?.[0];
		input.value = '';
		if (file) text = await file.text();
	}
	async function copyPrompt() {
		try { await navigator.clipboard.writeText(blueprintPrompt(description)); copied = true; } catch { failure = $_('community_setup.copy_failed'); }
	}
	function saveFile() {
		if (!blueprint) return;
		const link = document.createElement('a');
		link.href = URL.createObjectURL(new Blob([JSON.stringify(blueprint, null, 2)], { type: 'application/json' }));
		link.download = 'community-blueprint.json';
		link.click();
		URL.revokeObjectURL(link.href);
	}

	const build = () => during('build', async () => {
		if (!blueprint || !shown || stale) return;
		try {
			built = (await applySetup(server, $state.snapshot(blueprint) as Blueprint, shown.digest)).finished;
			note = moved ? $_('community_setup.discord_note', { values: { address: server || location.origin } }) : '';
			copied = false;
			shown = null; blueprint = null; template = null; moved = null; touched = false;
			onbuilt?.();
		} finally { await refreshStatus(); }
	});
	const goOn = () => during('resume', async () => { try { built = (await resumeSetup(server)).finished; } finally { await refreshStatus(); } });
	const takeBack = () => during('abandon', async () => { try { await abandonSetup(server); } finally { await refreshStatus(); } });

	function change(edit: (plan: Blueprint) => Blueprint) {
		if (!blueprint) return;
		blueprint = edit($state.snapshot(blueprint) as Blueprint);
		stale = true; touched = true;
	}
	const rename = (key: string, name: string) => change((plan) => ({ ...plan, rooms: plan.rooms.map((room) => (room.key === key ? { ...room, name } : room)) }));
	/** With everything that stands in it. */
	const leaveOut = (key: string) => change((plan) => {
		const gone = new Set([key]);
		for (let before = 0; before !== gone.size;) {
			before = gone.size;
			for (const room of plan.rooms) if (room.parent && gone.has(room.parent)) gone.add(room.key);
		}
		return { ...plan, rooms: plan.rooms.filter((room) => !gone.has(room.key)) };
	});
	const setAccess = (key: string, value: string) => change((plan) => ({
		...plan,
		rooms: plan.rooms.map((room) => {
			if (room.key !== key) return room;
			const { access: _old, ...rest } = room;
			if (value === 'folder') return rest;
			const access: Access = value.startsWith('role:') ? { who: 'role', role: value.slice(5) } : ({ who: value } as Access);
			return { ...rest, access };
		})
	}));
	const accessValue = (access: Access | undefined) => (!access ? 'folder' : access.who === 'role' ? `role:${access.role}` : access.who);
	const inPlan = $derived(new Map((blueprint?.rooms ?? []).map((room) => [room.key, room])));
	/** In the order the server showed; a room that was left out since is gone here too. */
	const rows = $derived((shown?.rooms ?? []).filter((room) => inPlan.has(room.key)));

	const KNOWN = new Set(['folder_name_shown', 'wider_than_folder', 'staff_post_only', 'anyone_can_take', 'holders_shown', 'role_opens_nothing', 'name_exists']);
	const some = (names: string[], most = 5) => names.slice(0, most).join(', ') + (names.length > most ? ` … (+${names.length - most})` : '');
	function words(remark: SetupRemark): string {
		if (!KNOWN.has(remark.code) || !remark.names?.length) return remark.message;
		return $_(`community_setup.warn_${remark.code}`, { values: { names: some(remark.names) } });
	}
	const lines = (value: string) => value.split('\n');
</script>

{#snippet roomRows(label: string, list: FormRoom[], set: (next: FormRoom[]) => void)}
	<fieldset class="rooms">
		<legend>{label}</legend>
		{#each list as room, at (at)}
			<div class="room">
				<input class="w-field" maxlength="80" aria-label={$_('community_setup.room_name')} value={room.name} oninput={(event) => set(list.map((one, n) => (n === at ? { ...one, name: event.currentTarget.value } : one)))} />
				<select class="w-field" aria-label={$_('community_setup.room_kind')} value={room.kind} onchange={(event) => set(list.map((one, n) => (n === at ? { ...one, kind: event.currentTarget.value as FormRoom['kind'] } : one)))}>
					{#each roomKinds as kind (kind)}<option value={kind}>{$_(`community_setup.kind_${kind}`)}</option>{/each}
				</select>
				<button type="button" class="w-btn w-btn--quiet" onclick={() => set(list.filter((_one, n) => n !== at))}>{$_('community_setup.remove')}</button>
			</div>
		{/each}
		<button type="button" class="w-btn w-btn--sm" onclick={() => set([...list, { name: '', kind: 'text' }])}>{$_('community_setup.add_room')}</button>
	</fieldset>
{/snippet}

<section class="community-setup" class:is-part={!heading} aria-label={$_('community_setup.title')}>
	{#if heading}<h3>{$_('community_setup.title')}</h3>{/if}
	<p>{$_('community_setup.intro')}</p>

	{#if hasUnfinished}
		<Notice tone="warn" title={$_('community_setup.unfinished')} text={$_('community_setup.unfinished_hint')}>
			{#snippet actions()}
				{#if waiting?.running}<button type="button" class="w-btn w-btn--sm w-btn--primary" onclick={goOn} disabled={!!busy}>{$_('community_setup.go_on')}</button>{/if}
				<button type="button" class="w-btn w-btn--sm" onclick={takeBack} disabled={!!busy}>{$_('community_setup.take_back')}</button>
			{/snippet}
		</Notice>
	{/if}
	{#if built}<Notice tone="info" title={$_('community_setup.built', { values: { rooms: built.rooms, roles: built.roles } })} text={$_('community_setup.built_next')} />{/if}
	{#if built && note}
		<label>{$_('community_setup.discord_note_label')}<textarea class="w-field" rows="3" bind:value={note} oninput={() => (copied = false)}></textarea><small>{$_('community_setup.discord_note_hint')}</small></label>
		<button type="button" class="w-btn" onclick={copyNote}>{copied ? $_('community_setup.copied') : $_('community_setup.discord_note_copy')}</button>
	{/if}
	{#if failure}
		<div class="refused" role="alert">
			<p>{failure}</p>
			{#if problems.length > 1}<ul>{#each problems as problem, at (at)}<li>{problem.message}</li>{/each}</ul>{/if}
		</div>
	{/if}

	{#if !hasUnfinished}
		<div class="ways" role="group" aria-label={$_('community_setup.ways')}>
			<button type="button" class="w-btn" aria-pressed={way === 'form'} onclick={() => (way = 'form')}>{$_('community_setup.way_form')}</button>
			<button type="button" class="w-btn" aria-pressed={way === 'text'} onclick={() => (way = 'text')}>{$_('community_setup.way_text')}</button>
			<button type="button" class="w-btn" aria-pressed={way === 'discord'} onclick={() => (way = 'discord')}>{$_('community_setup.way_discord')}</button>
		</div>

		{#if way === 'form'}
			<div class="examples"><span>{$_('community_setup.start_from')}</span>
				{#each Object.keys(FORM_EXAMPLES) as example (example)}
					<button type="button" class="w-btn w-btn--sm" onclick={() => (form = structuredClone(FORM_EXAMPLES[example as keyof typeof FORM_EXAMPLES]))}>{$_(`community_setup.example_${example}`)}</button>
				{/each}
			</div>
			<form onsubmit={(event) => { event.preventDefault(); lookAtForm(); }}>
				<label>{$_('community_setup.name')}<input class="w-field" maxlength="80" required bind:value={form.name} /></label>
				{@render roomRows($_('community_setup.shared_rooms'), form.sharedRooms, (next) => (form.sharedRooms = next))}
				<label>{$_('community_setup.team')}<input class="w-field" maxlength="40" bind:value={form.teamName} /><small>{$_('community_setup.team_hint')}</small></label>
				{#if form.teamName.trim()}{@render roomRows($_('community_setup.team_rooms'), form.teamRooms, (next) => (form.teamRooms = next))}{/if}
				<label>{$_('community_setup.groups')}<textarea class="w-field" rows="4" value={form.groups.join('\n')} oninput={(event) => (form.groups = lines(event.currentTarget.value))}></textarea><small>{$_('community_setup.groups_hint')}</small></label>
				<div class="pair">
					<label>{$_('community_setup.subgroups')}<input class="w-field" type="number" min="0" max="50" bind:value={form.subgroups} /></label>
					{#if form.subgroups > 0}<label>{$_('community_setup.subgroup_name')}<input class="w-field" maxlength="40" bind:value={form.subgroupName} /></label>{/if}
				</div>
				{@render roomRows($_('community_setup.group_rooms'), form.groupRooms, (next) => (form.groupRooms = next))}
				<label>{$_('community_setup.circles')}<textarea class="w-field" rows="3" value={form.circles.join('\n')} oninput={(event) => (form.circles = lines(event.currentTarget.value))}></textarea><small>{$_('community_setup.circles_hint')}</small></label>
				<label>{$_('community_setup.circles_folder')}<input class="w-field" maxlength="80" bind:value={form.circlesFolder} /></label>
				<button class="w-btn w-btn--primary" disabled={!!busy}>{busy === 'look' ? $_('community_setup.looking') : $_('community_setup.look')}</button>
			</form>
		{:else if way === 'discord'}
			<form onsubmit={(event) => { event.preventDefault(); void lookAtDiscord(true); }}>
				<label>{$_('community_setup.discord_link')}<input class="w-field" required inputmode="url" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="https://discord.new/…" bind:value={link} /><small>{$_('community_setup.discord_link_hint')}</small></label>
				<p>{$_('community_setup.discord_what')}</p>
				<button class="w-btn w-btn--primary" disabled={!!busy || !link.trim()}>{busy === 'look' ? $_('community_setup.looking') : $_('community_setup.look')}</button>
			</form>
			{#if moved && blueprint}
				{#if moved.openers.length}
					<label>{$_('community_setup.discord_everybody')}<select class="w-field" bind:value={everybody} onchange={() => lookAtDiscord(false)} disabled={!!busy}>
						<option value="">{$_('community_setup.discord_everybody_none')}</option>
						{#each moved.openers as role (role.id)}<option value={role.id}>{role.name}</option>{/each}
					</select><small>{$_('community_setup.discord_everybody_hint')}</small></label>
				{/if}
				{#if moved.idle.length}
					<label class="wait"><input type="checkbox" class="w-check" bind:checked={withIdle} onchange={() => lookAtDiscord(false)} disabled={!!busy} /><span>{$_('community_setup.discord_idle', { values: { count: moved.idle.length } })}<small>{some(moved.idle)}</small></span></label>
				{/if}
			{/if}
		{:else}
			<p>{$_('community_setup.ai_hint')}</p>
			<label>{$_('community_setup.describe')}<textarea class="w-field" rows="3" bind:value={description} oninput={() => (copied = false)}></textarea></label>
			<button type="button" class="w-btn" onclick={copyPrompt} disabled={!description.trim()}>{copied ? $_('community_setup.copied') : $_('community_setup.copy_prompt')}</button>
			<label>{$_('community_setup.paste')}<textarea class="w-field code" rows="8" spellcheck="false" bind:value={text}></textarea></label>
			<label>{$_('community_setup.open_file')}<input type="file" accept=".json,application/json" onchange={openFile} /></label>
			<button type="button" class="w-btn w-btn--primary" onclick={lookAtText} disabled={!!busy || !text.trim()}>{busy === 'look' ? $_('community_setup.looking') : $_('community_setup.look')}</button>
		{/if}
	{/if}

	{#if shown && blueprint}
		<div class="preview">
			<h4>{$_('community_setup.preview', { values: { name: shown.name } })}</h4>
			<p>{$_('community_setup.counts', { values: { ...shown.counts, kept: shown.kept.rooms } })}</p>
			{#if moved?.look.length}
				<h5>{$_('community_setup.discord_look')}</h5>
				<ul class="warnings">{#each moved.look as point (point.code)}<li>{$_(`community_setup.discord_look_${point.code}`, { values: { names: some(point.names, 30) } })}</li>{/each}</ul>
			{/if}
			{#if shown.warnings.length}<ul class="warnings">{#each shown.warnings as warning (warning.code)}<li>{words(warning)}</li>{/each}</ul>{/if}
			<p class="staff">{$_('community_setup.staff_note')}</p>
			<p class="kept"><strong>{retentionTitle(shown.retention, $_)}</strong> {$_('community_setup.retention_note', { values: { place: $_('rules_overview.home_admin_privacy') } })}</p>
			<label class="wait"><input type="checkbox" class="w-check" checked={blueprint.newMembersWait === true} onchange={(event) => change((plan) => ({ ...plan, newMembersWait: event.currentTarget.checked || undefined }))} /><span>{$_('community_setup.members_wait')}<small>{$_('community_setup.members_wait_hint')}</small></span></label>
			<div class="table" role="table" aria-label={$_('community_setup.preview', { values: { name: shown.name } })}>
				{#each rows as room (room.key)}
					{@const planned = inPlan.get(room.key)}
					<div class="row" role="row" style:--depth={room.depth}>
						<span role="cell" class="what"><small>{$_(`community_setup.kind_${room.kind}`)}</small><input class="w-field" maxlength="80" aria-label={$_('community_setup.room_name')} value={planned?.name} onchange={(event) => rename(room.key, event.currentTarget.value)} /></span>
						<span role="cell"><select class="w-field" aria-label={$_('community_setup.who_opens', { values: { name: room.name } })} value={accessValue(planned?.access)} onchange={(event) => setAccess(room.key, event.currentTarget.value)}>
							{#if room.parent}<option value="folder">{$_('community_setup.as_folder')}{#if room.inherited && !stale} ({room.roleName ?? $_(`community_setup.who_${room.access.who}`)}){/if}</option>{/if}
							{#each ['everyone', 'members', 'moderators', 'admins'] as who (who)}<option value={who}>{$_(`community_setup.who_${who}`)}</option>{/each}
							{#each blueprint.roles as role (role.key)}<option value={`role:${role.key}`}>{$_('community_setup.who_role', { values: { name: role.name } })}</option>{/each}
						</select></span>
						<span role="cell"><button type="button" class="w-btn w-btn--quiet" onclick={() => leaveOut(room.key)} aria-label={$_('community_setup.leave_out', { values: { name: room.name } })}>{$_('community_setup.remove')}</button></span>
					</div>
				{/each}
			</div>
			<div class="actions">
				{#if stale}
					<button type="button" class="w-btn w-btn--primary" onclick={() => look($state.snapshot(blueprint) as Blueprint)} disabled={!!busy}>{$_('community_setup.look_again')}</button>
				{:else}
					<button type="button" class="w-btn w-btn--primary" onclick={build} disabled={!!busy}>{busy === 'build' ? $_('community_setup.building') : $_('community_setup.build', { values: { rooms: shown.rooms.length } })}</button>
				{/if}
				<button type="button" class="w-btn" onclick={saveFile}>{$_('community_setup.save_file')}</button>
			</div>
		</div>
	{/if}
</section>

<style>
	.community-setup { display: grid; gap: 12px; padding: 20px 0; border-top: var(--w-bw) solid var(--w-line); }
	h3, h4, h5 { margin: 0; color: var(--w-text); font: var(--w-t-subhead); }
	h5 { font: var(--w-t-label); }
	p, small, .examples span { margin: 0; color: var(--w-mute); font: var(--w-t-small); }
	.is-part { padding: 0; border: 0; }
	form, .preview { display: grid; gap: 12px; }
	label { display: grid; gap: 4px; color: var(--w-text); font: var(--w-t-label); }
	.wait { grid-template-columns: auto minmax(0, 1fr); align-items: start; gap: 8px; }
	.wait span { display: grid; gap: 2px; }
	fieldset { display: grid; gap: 8px; margin: 0; padding: 0; border: 0; }
	legend { padding: 0; color: var(--w-text); font: var(--w-t-label); }
	.room { display: grid; grid-template-columns: minmax(0, 1fr) 160px auto; gap: 8px; }
	.rooms > .w-btn, form > .w-btn, .community-setup > .w-btn { justify-self: start; }
	.pair { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
	.ways, .examples, .actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
	.ways [aria-pressed='true'] { background: var(--w-accent-soft); }
	.code { font: var(--w-t-mono); }
	.refused { color: var(--w-danger); }
	.refused p { color: inherit; }
	.refused ul, .warnings { margin: 0; padding-left: 20px; font: var(--w-t-small); }
	.warnings { color: var(--w-text); }
	.table { max-height: 60vh; overflow: auto; border-top: var(--w-bw) solid var(--w-line); }
	.row { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 240px) auto; gap: 8px; align-items: center; padding: 6px 0 6px calc(var(--depth) * 20px); border-bottom: var(--w-bw) solid var(--w-line); }
	.what { display: grid; grid-template-columns: 96px minmax(0, 1fr); gap: 8px; align-items: center; }
	@media (max-width: 650px) {
		.room, .row, .pair { grid-template-columns: minmax(0, 1fr); }
		.row { padding-left: calc(var(--depth) * 10px); }
	}
</style>
