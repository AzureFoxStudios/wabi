<!--
	The set-up of a server nobody owns yet: nine small pages, a check at the end, and nothing is made before its
	button is pressed. Then it is built, and the last page has an invitation and the spare codes. The sign-in page
	loads this only on such a server (Login.svelte), and the words come along (words.ts). What is answered is in
	answers.ts, what is made of it in plan.ts, how it is made in build.ts. `resume` opens it where a building stopped.
-->
<script lang="ts">
	import { onMount, tick } from 'svelte';
	import { _, currentLocale, getAvailableLocales, setAppLocale } from '$lib/i18n';
	import Icon from '$lib/components/ui/Icon.svelte';
	import type { IconName } from '$lib/components/ui/icons';
	import Switch from '$lib/components/ui/Switch.svelte';
	import HouseRules from '$lib/houseRules/HouseRules.svelte';
	import House from './House.svelte';
	import RoomRows from './RoomRows.svelte';
	import { firstWords } from './words';
	import { smallPicture } from './smallPicture';
	import { withRetries, withStyles } from '$lib/withRetries';
	import type { Owner, Standing, Trouble } from './build';
	import { keepPlan, workLeft, type Plan, type Work } from './plan';
	import {
		DOORS, forgetAnswers, handleOf, keepAnswers, keptAnswers, KEEPS, missing, noAnswers, PARTS, PASSWORD_LEAST, passwordTooLong, PURPOSES, roomCount, roomProblem, startRooms, stepAt, STEPS,
		type Answers, type Door, type Purpose, type StepId
	} from './answers';

	let { server, address = '', onserver, resume, invitesOnly = false, ondone, onsignin }: {
		server: string;
		/** Shown with a way to another server, where somebody may have picked this one by mistake. */
		address?: string;
		onserver?: () => void;
		/** The owner signed in again and something of what they asked for is missing still. */
		resume?: Plan;
		/** The Wabi app on a computer runs this server. It always asks for an invitation, so nobody just walks in. */
		invitesOnly?: boolean;
		/** They go in. Without an owner they are in already. */
		ondone: (owner: Owner | null) => void;
		/** To the sign-in page: somebody else owns this server, or the sign-in ended. */
		onsignin: () => void;
	} = $props();

	const uid = $props.id();
	// svelte-ignore state_referenced_locally
	let answers = $state<Answers>(resume ? { ...resume.answers, step: 'check' } : keptAnswers(sessionStorage, server) ?? noAnswers());
	/** Only here, and gone with a reload. */
	let password = $state('');
	let again = $state('');
	let shown = $state(false);
	/** They came from the check to change one thing. What it was before, for Cancel. */
	let before = $state.raw<{ answers: Answers; password: string; again: string } | null>(null);
	let back = $state(false);
	let problem = $state('');
	let picking = $state(false);
	let page = $state<HTMLElement | null>(null);
	let picker = $state<HTMLInputElement | null>(null);
	let houseRules = $state<HouseRules | null>(null);

	let phase = $state<'ask' | 'stopped' | 'build' | 'ready'>('ask');
	let plan = $state<Plan | null>(null);
	let now = $state<Work | null>(null);
	let trouble = $state<Trouble | null>(null);
	let owner = $state.raw<Owner | null>(null);
	/** How the server stands for somebody who came back. */
	let standing = $state.raw<Standing | null>(null);
	let beside = $state(false);
	/** One press builds once, and goes in once. */
	let busy = $state(false);
	/** What builds and what comes after it. Fetched while they answer, so that nobody waits for it at the end. */
	type Rest = { build: typeof import('./build'); Building: typeof import('./Building.svelte').default; Ready: typeof import('./Ready.svelte').default };
	let rest = $state.raw<Rest | null>(null);
	let fetching: Promise<Rest> | null = null;
	const fetchRest = (): Promise<Rest> => (fetching ??= withRetries(() => withStyles(async () => {
		const [build, building, ready] = await Promise.all([import('./build'), import('./Building.svelte'), import('./Ready.svelte')]);
		return { build, Building: building.default, Ready: ready.default };
	})).then((found) => (rest = found), (error) => { fetching = null; throw error; }));
	let notLoaded = $state(false);

	const PURPOSE_ICON: Record<Purpose, IconName> = { friends: 'users', project: 'columns', community: 'home', school: 'book', business: 'layers', empty: 'plus' };
	const DOOR_ICON: Record<Door, IconName> = { invite: 'key', open: 'lockOpen', closed: 'lock' };
	const step = $derived(answers.step);
	const at = $derived(stepAt(step));
	const part = $derived(STEPS[at].part);
	const word = (name: string) => $_(`first_steps.r_${name}`);
	const rooms = $derived(answers.rooms[answers.purpose] ?? []);
	const wrongRoom = $derived(problem.startsWith('room_') ? roomProblem(rooms) : null);
	const rules = $derived(answers.rules.filter((rule) => rule.name.trim() || rule.more.trim()));
	const asksHandle = $derived(answers.ownHandle || (answers.name.trim().length > 1 && missing('name', answers, [], '', '') === 'handle'));
	const initials = $derived((answers.place.trim().split(/\s+/).map((one) => [...one][0] ?? '').join('').slice(0, 2) || 'W').toUpperCase());
	const guests = $derived(answers.door === 'open' && answers.guests);
	const doors = $derived(DOORS.filter((door) => door !== 'open' || !invitesOnly));
	const closedFolders = $derived(rooms.filter((room) => room.closedFor));
	const past = (id: StepId) => at >= stepAt(id);

	$effect(() => { const kept = $state.snapshot(answers); if (phase === 'ask') keepAnswers(sessionStorage, server, kept); });
	$effect(() => { if (past('place')) void fetchRest().catch(() => { /* asked for again at the end */ }); });
	$effect(() => { if (past('purpose') && !answers.rooms[answers.purpose]) answers.rooms[answers.purpose] = startRooms(answers.purpose, word); });
	// What was wrong is no longer said once something changed.
	$effect(() => { JSON.stringify([answers, password, again]); problem = ''; });

	async function go(id: StepId, backwards = false): Promise<void> {
		back = backwards;
		answers.step = id;
		shown = false;
		await tick();
		if (page) page.scrollTop = 0;
		page?.querySelector<HTMLElement>('h1')?.focus({ preventScroll: true });
	}
	async function toHeading(): Promise<void> {
		await tick();
		if (page) page.scrollTop = 0;
		page?.querySelector<HTMLElement>('h1')?.focus({ preventScroll: true });
	}
	/** Builds what isn't there yet: all of it at first, and after trouble only the rest. */
	async function construct(): Promise<void> {
		if (busy) return;
		busy = true;
		try { await work(); } finally { busy = false; }
	}
	async function work(): Promise<void> {
		notLoaded = false;
		const found = await fetchRest().catch(() => null);
		if (!found) { notLoaded = true; return; }
		plan ??= { answers: { ...$state.snapshot(answers), pasted: '' }, done: [] };
		const mine = $state.snapshot(plan) as Plan, first = phase !== 'build';
		phase = 'build'; trouble = null;
		if (first) await toHeading();
		const met = await found.build.build(server, mine, async () => { owner = await found.build.makeOwner(server, mine, password); }, (made, doing) => {
			// The answers were for the time before there was an account.
			if (made.done.includes('account')) forgetAnswers(sessionStorage, server);
			plan = { ...made }; now = doing;
		}, word('general'));
		plan = { ...mine }; now = null; trouble = met;
		if (!met) phase = 'ready';
		if (met?.why === 'owned') forgetAnswers(sessionStorage, server);
		await toHeading();
	}
	/** What doesn't work can wait: Settings has it too. */
	async function leaveOut(): Promise<void> {
		if (!plan || !trouble || !rest || busy) return;
		// Somewhere to write has to be: one channel made the ordinary way takes the place of the planned ones.
		if (trouble.at === 'rooms') plan.one = true;
		else {
			// The last page says who gets in, so it has to be what the server really does.
			const wanted = plan.answers;
			if (trouble.at === 'door') { const really = await rest.build.doorNow(); Object.assign(answers, really); plan.answers = { ...wanted, ...really }; }
			// A newer server took the door together with the account, so it can stand all the same.
			if (trouble.at === 'door' && wanted.door === plan.answers.door && (wanted.door === 'open' && wanted.guests) === plan.answers.guests) plan.done = [...plan.done, 'door'];
			else plan.left = [...(plan.left ?? []), trouble.at];
		}
		keep();
		void construct();
	}
	const keep = () => keepPlan(localStorage, server, $state.snapshot(plan) as Plan);
	/** Somebody came back to an unfinished set-up: first they see how it stands. Nothing is written until they say so. */
	async function look(): Promise<void> {
		if (!resume || busy) return;
		busy = true; notLoaded = false; trouble = null;
		try {
			const found = await fetchRest();
			if (!workLeft(resume).length) { plan = { ...resume }; phase = 'ready'; }
			else {
				standing = await found.build.lookAt(server, $state.snapshot(resume) as Plan);
				plan = standing.plan;
				phase = workLeft(plan).length ? 'stopped' : 'ready';
			}
		} catch { notLoaded = true; }
		finally { busy = false; }
		await toHeading();
	}
	function goOn(): void {
		if (!plan) return;
		if (standing?.others && !beside) plan.kept = [...(plan.kept ?? []), 'rooms'];
		standing = null;
		void construct();
	}
	/** In, or back to the app. The server hears that the set-up is over, and until it did, it is kept in mind here. */
	async function leave(): Promise<void> {
		if (busy) return;
		busy = true;
		const last = $state.snapshot(plan ?? resume) as Plan;
		try { await (rest ?? await fetchRest()).build.settle(server, last); } catch { /* the next visit says it */ }
		busy = false;
		ondone(owner);
	}
	/** There is no account yet, so everything can still be changed. */
	async function backToCheck(): Promise<void> {
		phase = 'ask'; plan = null; trouble = null;
		await toHeading();
	}
	async function next(event?: Event): Promise<void> {
		event?.preventDefault();
		if (phase === 'stopped') return goOn();
		if (phase === 'build') { if (trouble?.why === 'owned' || trouble?.why === 'signed_out') onsignin(); else if (trouble) void construct(); return; }
		if (phase === 'ready') return leave();
		// A text in the box becomes the list first, so that they see what it turned into.
		if (step === 'rules' && houseRules?.take()) return;
		const lacks = missing(step, answers, rooms, password, again);
		if (lacks) {
			await tick();
			problem = lacks;
			await tick();
			const field = page?.querySelector<HTMLElement>('[aria-invalid="true"]');
			if (field) field.focus();
			// No field is to blame. Under a long list the sentence would stand where nobody sees it.
			else page?.querySelector('#fs-wrong')?.scrollIntoView({ block: 'nearest' });
			return;
		}
		if (step === 'rules') answers.rules = rules;
		if (step === 'door' && !doors.includes(answers.door)) answers.door = 'invite';
		if (step === 'check') {
			if (!password) return changeOne('password');
			return construct();
		}
		if (before) { before = null; return go('check'); }
		await go(STEPS[at + 1].id);
	}
	async function previous(): Promise<void> {
		if (!before) return go(STEPS[at - 1].id, true);
		({ answers, password, again } = before);
		before = null;
		await go('check', true);
	}
	function changeOne(id: StepId): Promise<void> {
		before = { answers: $state.snapshot(answers), password, again };
		return go(id, true);
	}
	/** The heading has the focus when a page opens, so that it is read out. Whoever just types means the field below it. */
	function fromHeading(event: KeyboardEvent): void {
		if (event.target !== event.currentTarget || event.ctrlKey || event.metaKey || event.altKey) return;
		if (event.key === 'Enter') void next(event);
		else if (event.key.length === 1 && event.key !== ' ') page?.querySelector<HTMLInputElement>('.first input, input.first')?.focus();
	}
	function named(name: string): void {
		answers.name = name;
		if (!answers.ownHandle) answers.handle = handleOf(name);
	}
	function takeHandle(typed: string): string {
		answers.ownHandle = true;
		return (answers.handle = typed.toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 32));
	}
	async function picture(file: File | undefined): Promise<void> {
		if (!file) return;
		picking = true;
		try { answers.picture = await smallPicture(file); }
		catch { await tick(); problem = 'picture'; }
		finally { picking = false; if (picker) picker.value = ''; }
	}
	async function speak(code: string): Promise<void> {
		await firstWords(code);
		await setAppLocale(code);
	}

	onMount(() => {
		// A phone's keyboard covers the page instead of making it smaller: then Next would lie under it.
		const view = window.visualViewport;
		const fit = () => page?.closest<HTMLElement>('.first-steps')?.style.setProperty('--fs-view', view && view.scale < 1.05 ? `${Math.round(view.height)}px` : '100dvh');
		fit();
		view?.addEventListener('resize', fit);
		if (resume) void look();
		else if (step !== 'hello') page?.querySelector<HTMLElement>('h1')?.focus({ preventScroll: true });
		return () => view?.removeEventListener('resize', fit);
	});
</script>

{#snippet heading()}
	<!-- svelte-ignore a11y_no_noninteractive_element_interactions, a11y_no_noninteractive_tabindex -->
	<h1 tabindex="-1" onkeydown={fromHeading}><span class="sr-only">{$_('first_steps.count', { values: { at, all: STEPS.length - 1 } })}. </span>{$_(`first_steps.${step}_title`)}</h1>
	<p class="sub">{$_(`first_steps.${step}_text`)}</p>
{/snippet}
{#snippet wrong(ids: string[])}{#if ids.includes(problem)}<p class="wrong" id="fs-wrong" role="alert">{$_(problem === 'picture' ? 'first_steps.picture_bad' : problem === 'rules_left' ? 'house_rules.left_first' : `first_steps.miss_${problem}`)}</p>{/if}{/snippet}
{#snippet row(what: string, id: StepId, value: import('svelte').Snippet)}
	<div><dt>{what}</dt><dd>{@render value()}</dd><button type="button" class="link" aria-label={$_('first_steps.change_what', { values: { what } })} onclick={() => void changeOne(id)}>{$_('first_steps.change')}</button></div>
{/snippet}

<div class="first-steps">
	<div class="window">
		<aside class="art">
			<House lit={past('name') && answers.name.trim() !== ''} door={past('password') && (password !== '' || past('place'))} sign={past('place') ? answers.place : ''} rooms={past('purpose') ? roomCount(rooms) : 0}
				gate={past('door') ? answers.door : null} moon={past('keep') ? answers.keep : null} rules={rules.length} busy={phase === 'build' && !trouble} done={phase === 'ready'} />
			<ol class="parts" aria-label={$_('first_steps.parts_label')}>
				{#each PARTS as name, number (name)}
					{@const mine = STEPS.filter((one) => one.part === name)}{@const over = phase === 'ready' || (part !== null && PARTS.indexOf(part) > number)}{@const now = phase !== 'ready' && part === name}
					<li class:over class:now>
						<button type="button" disabled={!over || phase !== 'ask'} aria-current={now ? 'step' : undefined} onclick={() => { before = null; void go(mine[0].id, true); }}>
							<span class="mark">{#if over}<Icon name="check" size={13} stroke={2.4} />{:else}{number + 1}{/if}</span><span class="label">{$_(`first_steps.part_${name}`)}</span>
							<span class="dots" aria-hidden="true">{#each mine as one (one.id)}<i class:full={stepAt(one.id) <= at}></i>{/each}</span>
						</button>
					</li>
				{/each}
			</ol>
		</aside>
		<form class="stage" novalidate onsubmit={next} autocomplete="on">
			<div class="page" class:back bind:this={page}>
				{#key `${phase === 'stopped' ? 'build' : phase} ${step}`}
					<div class="leaf" class:hello={step === 'hello'}>
						{#if (phase === 'build' || phase === 'stopped') && rest && plan}<rest.Building {plan} {now} {trouble} {server} {standing} bind:beside />
						{:else if phase === 'ready' && rest && plan}<rest.Ready {server} {plan} {password} oninvited={() => { if (!plan) return; plan.invited = true; keep(); }} />
						{:else if resume}<h1 tabindex="-1">{$_('first_steps.stuck_title', { values: { name: answers.place } })}</h1><p class="sub" role="status">{$_(notLoaded ? 'first_steps.look_failed' : 'first_steps.looking')}</p>
						{:else if step === 'hello'}
							<h1 tabindex="-1">{$_('first_steps.hello_title_1')}<br />{$_('first_steps.hello_title_2')}</h1>
							<p class="sub">{$_('first_steps.hello_text')}</p>
							<div class="begin">
								<button type="submit" class="w-btn w-btn--primary w-btn--lg">{$_('first_steps.start')}</button>
								<label class="tongue"><Icon name="globe" size={16} /><select aria-label={$_('first_steps.language')} value={$currentLocale} onchange={(event) => void speak(event.currentTarget.value)}>{#each getAvailableLocales() as one (one.code)}<option value={one.code}>{one.label}</option>{/each}</select></label>
							</div>
							{#if onserver}<p class="elsewhere login-server-address">{#if address}<Icon name="server" size={14} /><span>{address}</span>{/if}<button type="button" class="link login-change-server" onclick={onserver}>{$_('login.auth.change_server_button')}</button></p>{/if}
						{:else if step === 'name'}
							{@render heading()}
							<label class="field">{$_('first_steps.name_label')}<input class="w-field first" value={answers.name} oninput={(event) => named(event.currentTarget.value)} maxlength="32" autocomplete="name" enterkeyhint="next" placeholder={$_('first_steps.name_ph')} aria-invalid={problem.startsWith('name') || undefined} aria-describedby={problem.startsWith('name') ? 'fs-wrong' : undefined} /></label>
							{@render wrong(['name', 'name_hidden', 'name_at'])}
							{#if asksHandle}
								<label class="field">{$_('first_steps.handle_label')}<span class="w-field at"><span aria-hidden="true">@</span><input id="{uid}-handle" value={answers.handle} oninput={(event) => (event.currentTarget.value = takeHandle(event.currentTarget.value))} maxlength="32" autocomplete="username" autocapitalize="none" spellcheck="false" enterkeyhint="next" aria-invalid={problem === 'handle' || undefined} aria-describedby={problem === 'handle' ? 'fs-wrong' : `${uid}-handle-rule`} /></span></label>
								<p class="hint" id="{uid}-handle-rule">{$_('first_steps.handle_rule')}</p>
								{@render wrong(['handle'])}
							{:else if answers.handle}
								<p class="hint">{$_('first_steps.handle_hint')} <b translate="no">@{answers.handle}</b> <button type="button" class="link" onclick={() => { answers.ownHandle = true; void tick().then(() => document.getElementById(`${uid}-handle`)?.focus()); }}>{$_('first_steps.handle_change')}</button></p>
							{/if}
						{:else if step === 'password'}
							{@render heading()}
							<!-- For the browser that keeps the password. -->
							<input class="sr-only" tabindex="-1" aria-hidden="true" autocomplete="username" value={answers.handle} readonly />
							<label class="field">{$_('first_steps.password_label')}<span class="w-field secret first"><input type={shown ? 'text' : 'password'} bind:value={password} autocomplete="new-password" autocapitalize="none" spellcheck="false" enterkeyhint="next" aria-invalid={problem.startsWith('password') || passwordTooLong(password) || undefined} aria-describedby={problem.startsWith('password') || passwordTooLong(password) ? 'fs-wrong' : `${uid}-long`} /><button type="button" class="w-btn w-btn--quiet w-btn--sm" aria-pressed={shown} onclick={() => (shown = !shown)}>{$_(shown ? 'first_steps.hide' : 'first_steps.show')}</button></span></label>
							<label class="field">{$_('first_steps.password_again')}<span class="w-field secret"><input type={shown ? 'text' : 'password'} bind:value={again} autocomplete="new-password" autocapitalize="none" spellcheck="false" enterkeyhint="next" aria-invalid={problem === 'again' || undefined} aria-describedby={problem === 'again' ? 'fs-wrong' : undefined} /></span></label>
							<p class="ticks">
								{#each [{ key: 'password_long', yes: [...password].length >= PASSWORD_LEAST }, { key: 'password_same', yes: password !== '' && password === again }] as one (one.key)}<span class:yes={one.yes} id={one.key === 'password_long' ? `${uid}-long` : undefined}><Icon name={one.yes ? 'check' : 'shapeEllipse'} size={13} />{$_(`first_steps.${one.key}`)}</span>{/each}
							</p>
							{#if passwordTooLong(password)}<p class="wrong" id="fs-wrong" role="alert">{$_('first_steps.miss_password_most')}</p>{:else}{@render wrong(['password', 'again'])}{/if}
						{:else if step === 'place'}
							{@render heading()}
							<div class="sign">
								<button type="button" class="picture" aria-busy={picking} aria-label={$_(answers.picture ? 'first_steps.picture_change' : 'first_steps.picture_add')} onclick={() => picker?.click()}>
									{#if answers.picture}<img src={answers.picture} alt="" />{:else}<span aria-hidden="true">{initials}</span>{/if}<small aria-hidden="true">{$_(answers.picture ? 'first_steps.change' : 'first_steps.picture_add')}</small>
								</button>
								<label class="field">{$_('first_steps.place_label')}<input class="w-field first" bind:value={answers.place} maxlength="80" autocomplete="off" enterkeyhint="next" placeholder={$_('first_steps.place_ph')} aria-invalid={problem.startsWith('place') || undefined} aria-describedby={problem.startsWith('place') ? 'fs-wrong' : undefined} /></label>
							</div>
							{#if answers.picture}<button type="button" class="link" onclick={() => (answers.picture = '')}>{$_('first_steps.picture_remove')}</button>{/if}
							<input type="file" accept="image/*" hidden bind:this={picker} onchange={(event) => void picture(event.currentTarget.files?.[0])} />
							{@render wrong(['place', 'place_hidden', 'picture'])}
						{:else if step === 'purpose'}
							{@render heading()}
							<div class="cards two" role="radiogroup" aria-label={$_('first_steps.purpose_title')}>
								{#each PURPOSES as one (one)}<label class="card"><input type="radio" name="{uid}-purpose" value={one} bind:group={answers.purpose} /><Icon name={PURPOSE_ICON[one]} size={22} /><b>{$_(`first_steps.purpose_${one}`)}</b><small>{$_(`first_steps.purpose_${one}_text`)}</small></label>{/each}
							</div>
						{:else if step === 'rooms'}
							{@render heading()}
							<RoomRows {rooms} wrong={wrongRoom?.id ?? null} onchange={(changed) => (answers.rooms[answers.purpose] = changed)} />
							{@render wrong(['room_empty', 'room_twice', 'room_hidden', 'rooms_none'])}
						{:else if step === 'door'}
							{@render heading()}
							<div class="cards" role="radiogroup" aria-label={$_('first_steps.door_title')}>
								{#each doors as one (one)}<label class="card"><input type="radio" name="{uid}-door" value={one} bind:group={answers.door} /><Icon name={DOOR_ICON[one]} size={22} /><b>{$_(`first_steps.door_${one}`)}{#if one === 'invite'}<span class="tag">{$_('first_steps.door_tag')}</span>{/if}</b><small>{$_(`first_steps.door_${one}_text`)}</small></label>{/each}
							</div>
							<!-- A server that asks for an invitation, or is shut, takes no guests. -->
							{#if answers.door === 'open'}<div class="switch"><Switch id="{uid}-guests" labelledby="{uid}-guests-label" describedby="{uid}-guests-text" bind:checked={answers.guests} /><label for="{uid}-guests"><span id="{uid}-guests-label">{$_('first_steps.guests')}</span><small id="{uid}-guests-text">{$_('first_steps.guests_text')}</small></label></div>{/if}
						{:else if step === 'keep'}
							{@render heading()}
							<div class="ladder" role="radiogroup" aria-label={$_('first_steps.keep_title')}>
								{#each KEEPS as one, number (one)}<label class:full={number <= KEEPS.indexOf(answers.keep)}><input type="radio" name="{uid}-keep" value={one} bind:group={answers.keep} /><span>{$_(`first_steps.keep_${one}`)}</span></label>{/each}
							</div>
							<div class="say" aria-live="polite"><p>{$_(`first_steps.keep_${answers.keep}_text`)}</p>{#if answers.keep !== 'live' && answers.keep !== 'forever'}<p class="disk">{$_('first_steps.keep_disk')}</p>{/if}</div>
						{:else if step === 'rules'}
							{@render heading()}
							<HouseRules bind:this={houseRules} rules={answers.rules} bind:pasted={answers.pasted} bind:left={answers.left} onchange={(changed) => (answers.rules = changed)} />
							{#if rules.length}<div class="switch"><Switch id="{uid}-yes" labelledby="{uid}-yes-label" bind:checked={answers.sayYes} /><label for="{uid}-yes" id="{uid}-yes-label">{$_('house_rules.say_yes')}</label></div>{/if}
							{@render wrong(['rules_long', 'rules_left'])}
						{:else}
							{@render heading()}
							<div class="sum">
								<section><h2>{$_('first_steps.part_you')}</h2><dl>
									{#snippet name()}{answers.name.trim()} <small translate="no">@{answers.handle}</small>{/snippet}{@render row($_('first_steps.check_name'), 'name', name)}
									{#snippet secret()}{#if password}{'•'.repeat(12)}{:else}<strong>{$_('first_steps.check_password_again')}</strong>{/if}{/snippet}{@render row($_('first_steps.check_password'), 'password', secret)}
								</dl></section>
								<section><h2>{$_('first_steps.part_place')}</h2><dl>
									{#snippet place()}{#if answers.picture}<img src={answers.picture} alt="" />{/if}{answers.place.trim()}{/snippet}{@render row($_('first_steps.check_server'), 'place', place)}
									{#snippet inside()}{rooms.filter((room) => room.kind !== 'folder').map((room) => room.name.trim()).join(', ')}{#each closedFolders as folder (folder.id)}<small class="under">{$_('first_steps.check_closed', { values: { folder: folder.name.trim(), role: folder.closedFor } })}</small>{/each}{/snippet}{@render row($_('first_steps.check_rooms', { values: { count: roomCount(rooms) } }), 'rooms', inside)}
								</dl></section>
								<section><h2>{$_('first_steps.part_house')}</h2><dl>
									{#snippet who()}{@const name = $_(`first_steps.door_${answers.door}`)}{guests ? $_('first_steps.check_guests', { values: { door: name } }) : name}{/snippet}{@render row($_('first_steps.check_door'), 'door', who)}
									{#snippet stay()}{$_(`first_steps.keep_${answers.keep}`)}{/snippet}{@render row($_('first_steps.check_keep'), 'keep', stay)}
									{#snippet house()}{#if rules.length}<ol>{#each rules as rule (rule.id)}<li>{rule.name.trim() || rule.more.trim()}</li>{/each}</ol>{#if answers.sayYes}<small class="under">{$_('first_steps.check_yes')}</small>{/if}{:else}{$_('first_steps.check_rules_none')}{/if}{/snippet}{@render row($_('first_steps.check_rules'), 'rules', house)}
								</dl></section>
							</div>
							<p class="rest">{$_('first_steps.check_rest')}</p>
							{#if notLoaded}<p class="wrong" role="alert">{$_('first_steps.not_loaded')}</p>{/if}
						{/if}
					</div>
				{/key}
			</div>
			{#if phase === 'build'}
				<div class="bar">
					{#if !trouble}<span class="count">{$_('first_steps.keep_open')}</span>
					{:else if trouble.why === 'owned' || trouble.why === 'signed_out'}<span></span><button type="submit" class="w-btn w-btn--primary">{$_('first_steps.to_sign_in')}</button>
					{:else}
						{#if trouble.at === 'account'}<button type="button" class="w-btn" onclick={() => void backToCheck()}>{$_('first_steps.back')}</button>
						{:else if trouble.at === 'door' && trouble.why === 'line'}<span></span>
						{:else if trouble.at !== 'rooms' || !plan?.one}<button type="button" class="w-btn" onclick={() => void leaveOut()}>{$_(trouble.at === 'rooms' ? 'first_steps.one_channel' : 'first_steps.leave_out')}</button>{:else}<span></span>{/if}
						<button type="submit" class="w-btn w-btn--primary">{$_('first_steps.again')}</button>
					{/if}
				</div>
			{:else if phase === 'stopped'}
				<div class="bar"><button type="button" class="w-btn" disabled={busy} onclick={() => void leave()}>{$_('first_steps.leave')}</button><button type="submit" class="w-btn w-btn--primary">{$_('first_steps.go_on')}</button></div>
			{:else if phase === 'ready'}
				<div class="bar"><span></span><button type="submit" class="w-btn w-btn--primary" disabled={busy}>{$_('first_steps.go_in')}</button></div>
			{:else if resume}
				{#if notLoaded}<div class="bar"><button type="button" class="w-btn" disabled={busy} onclick={() => ondone(null)}>{$_('first_steps.later')}</button><button type="button" class="w-btn w-btn--primary" onclick={() => void look()}>{$_('first_steps.again')}</button></div>{/if}
			{:else if step !== 'hello'}
				<div class="bar" class:long={step === 'check'}>
					<button type="button" class="w-btn" onclick={() => void previous()}>{$_(before ? 'first_steps.cancel' : 'first_steps.back')}</button>
					<span class="count" aria-hidden="true">{$_('first_steps.count', { values: { at, all: STEPS.length - 1 } })}</span>
					<button type="submit" class="w-btn w-btn--primary">{$_(step === 'check' ? 'first_steps.build' : before ? 'first_steps.done' : step === 'rules' && !rules.length && !answers.pasted.trim() ? 'first_steps.skip' : 'first_steps.next')}</button>
				</div>
			{/if}
		</form>
	</div>
</div>

<style>
	/* The hill of the opening page (styles/opening.css), mixed from the look in the same way. */
	.first-steps {
		--sky: color-mix(in srgb, var(--w-info) 19%, color-mix(in srgb, var(--w-text) 5%, var(--w-bg)));
		--hill-a: color-mix(in srgb, var(--sky) 74%, var(--w-bg));
		--hill-b: color-mix(in srgb, var(--sky) 52%, var(--w-bg));
		--hill-c: color-mix(in srgb, var(--sky) 32%, var(--w-bg));
		--roof: color-mix(in srgb, var(--w-text) 50%, var(--sky));
		--shade: color-mix(in srgb, var(--w-text) 20%, var(--sky));
		--wall: color-mix(in srgb, var(--w-sink) 75%, var(--w-bg));
		--dark: color-mix(in srgb, var(--wall) 60%, var(--sky));
		--side: color-mix(in srgb, var(--sky) 88%, var(--w-text));
		--tree: color-mix(in srgb, var(--w-sink) 85%, var(--w-bg));
		--way: color-mix(in srgb, var(--w-text) 18%, var(--sky));
		--star: color-mix(in srgb, var(--w-text) 70%, var(--sky));
		--moon: color-mix(in srgb, var(--w-text) 88%, var(--sky));
		--board: color-mix(in srgb, var(--w-text) 90%, var(--sky));
		--ink: var(--w-bg);
		--people: color-mix(in srgb, var(--w-text) 94%, var(--sky));
		--lit: var(--w-warn);
		--over: var(--w-text);
		display: grid;
		place-items: center;
		box-sizing: border-box;
		height: var(--fs-view, 100dvh);
		padding: 24px;
		background: var(--w-bg);
		color: var(--w-text);
		font: 400 calc(15px * var(--w-fs, 1)) / 1.55 var(--w-sans);
		container-type: size;
	}
	:global(:root[data-mode='light']) .first-steps {
		--sky: color-mix(in srgb, var(--w-info) 16%, color-mix(in srgb, var(--w-text) 37%, var(--w-bg)));
		--hill-a: color-mix(in srgb, var(--sky) 76%, var(--w-bg));
		--hill-b: color-mix(in srgb, var(--sky) 50%, var(--w-bg));
		--hill-c: color-mix(in srgb, var(--sky) 28%, var(--w-bg));
		--roof: var(--w-sink);
		--shade: color-mix(in srgb, var(--sky) 60%, var(--w-bg));
		--wall: color-mix(in srgb, var(--w-text) 92%, var(--w-bg));
		--dark: color-mix(in srgb, var(--w-text) 88%, var(--w-bg));
		--side: color-mix(in srgb, var(--w-text) 74%, var(--w-bg));
		--tree: color-mix(in srgb, var(--w-text) 84%, var(--w-bg));
		--way: color-mix(in srgb, var(--sky) 44%, var(--w-bg));
		--star: var(--w-sink);
		--moon: var(--w-sink);
		--board: var(--w-sink);
		--ink: var(--w-text);
		--people: var(--wall);
		--lit: color-mix(in srgb, var(--w-warn) 70%, var(--w-bg));
		--over: var(--w-sink);
	}
	.window { display: grid; grid-template: minmax(0, 1fr) / 262px minmax(0, 1fr); box-sizing: border-box; width: min(1120px, 100%); height: min(700px, 100%); overflow: hidden; border: var(--w-bw, 1px) solid var(--w-line); border-radius: var(--radius-lg); background: var(--w-lift, var(--w-bg)); box-shadow: var(--w-shadow); }
	.art { position: relative; overflow: hidden; background: linear-gradient(color-mix(in srgb, var(--sky) 60%, var(--w-bg)), var(--sky) 62%); color: var(--over); }
	:global(:root[data-mode='light']) .art { background: linear-gradient(color-mix(in srgb, var(--sky) 86%, var(--w-text)), var(--sky) 62%); }

	.parts { position: relative; display: grid; gap: 2px; margin: 0; padding: 20px 14px; list-style: none; }
	.parts button { display: grid; grid-template-columns: 22px 1fr auto; align-items: center; gap: 10px; width: 100%; padding: 6px 8px; border: 0; border-radius: var(--radius-sm); background: none; color: inherit; font: inherit; text-align: start; opacity: 0.72; }
	.parts :is(.over, .now) button { opacity: 1; }
	.parts button:not(:disabled) { cursor: pointer; }
	.parts button:not(:disabled):hover { background: color-mix(in srgb, currentColor 9%, transparent); }
	.mark { display: grid; place-items: center; width: 20px; height: 20px; border: 1px solid currentColor; border-radius: 50%; font-size: 12px; font-weight: 500; line-height: 1; }
	.now .mark { border-color: var(--lit); background: var(--lit); color: var(--w-bg); }
	:global(:root[data-mode='light']) .now .mark { color: var(--w-text); }
	.dots { display: flex; gap: 4px; }
	.dots i { width: 5px; height: 5px; border-radius: 50%; background: currentColor; opacity: 0.4; }
	.dots .full { opacity: 1; }
	.now .dots .full { background: var(--lit); }

	.stage { display: grid; grid-template-rows: minmax(0, 1fr) auto; min-width: 0; margin: 0; }
	.page { overflow: hidden auto; overscroll-behavior: contain; scrollbar-width: thin; }
	.leaf { box-sizing: border-box; min-height: 100%; padding: 40px 44px 24px; animation: come 0.26s both var(--w-ease, ease-out); }
	.back .leaf { animation-name: return; }
	@keyframes come { from { opacity: 0; transform: translateX(16px); } }
	@keyframes return { from { opacity: 0; transform: translateX(-16px); } }
	/* Building.svelte and Ready.svelte have these too. */
	.leaf :global(h1) { margin: 0; outline: 0; font: 600 calc(29px * var(--w-fs, 1)) / 1.22 var(--w-serif); text-wrap: balance; }
	:global(:root[data-script='thai']) .leaf :global(h1) { line-height: 1.45; }
	.leaf :global(.sub) { max-width: 48ch; margin: 8px 0 24px; color: var(--w-mute); text-wrap: pretty; }
	.hello { display: grid; align-content: center; }
	.hello :global(h1) { font-size: calc(38px * var(--w-fs, 1)); }
	.hello :global(.sub) { margin: 14px 0 28px; font-size: calc(16.5px * var(--w-fs, 1)); }
	.begin { display: flex; flex-wrap: wrap; align-items: center; gap: 12px 20px; }
	.tongue { display: inline-flex; align-items: center; gap: 8px; min-height: 44px; color: var(--w-mute); }
	.tongue select { min-height: 32px; border: 0; background: none; color: inherit; font: inherit; cursor: pointer; }
	.tongue option { background: var(--w-bg); color: var(--w-text); }
	.elsewhere { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin: 28px 0 0; color: var(--w-mute); overflow-wrap: anywhere; }
	.bar { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 14px 24px; border-top: var(--w-bw, 1px) solid var(--w-line); background: var(--w-sink); }
	.bar :global(.w-btn) { min-height: 40px; padding-inline: 18px; }
	.count { margin-left: auto; color: var(--w-mute); font: var(--w-t-small); font-variant-numeric: tabular-nums; }

	.field { display: grid; gap: 6px; max-width: 380px; margin-bottom: 16px; font: var(--w-t-label); }
	.field :global(.w-field) { width: 100%; min-height: 42px; font-weight: 400; }
	:is(input.w-field, .w-field input) { font-size: 16px; }
	/* The heading has the focus, and typing goes here. */
	.leaf:has(h1:focus) :is(input.first, .first) { border-color: var(--w-accent); }
	.at, .secret { display: flex; align-items: center; gap: 2px; }
	.at > span { color: var(--w-mute); }
	.at input, .secret input { flex: 1; min-width: 0; }
	.hint { max-width: 48ch; margin: -6px 0 16px; color: var(--w-mute); font: var(--w-t-small); }
	.hint b { color: var(--w-text); font-weight: 500; overflow-wrap: anywhere; }
	.link { padding: 4px 2px; border: 0; background: none; color: var(--w-accent); font: inherit; text-decoration: underline; text-underline-offset: 3px; cursor: pointer; }
	.link:focus-visible { border-radius: 3px; outline: 2px solid var(--w-accent); outline-offset: 1px; }
	.wrong { max-width: 52ch; margin: 4px 0 16px; color: var(--w-danger); }
	.ticks { display: flex; flex-wrap: wrap; gap: 6px 18px; margin: 0 0 12px; color: var(--w-mute); font: var(--w-t-small); }
	.ticks span { display: inline-flex; align-items: center; gap: 6px; }
	.ticks .yes { color: var(--w-ok, var(--w-text)); }
	.sign { display: flex; align-items: flex-start; gap: 18px; }
	.sign .field { flex: 1; min-width: 0; }
	.picture { position: relative; display: grid; flex: none; place-items: center; width: 92px; height: 92px; padding: 0; overflow: hidden; border: 1px dashed var(--w-line-strong); border-radius: 18px; background: var(--w-raise); color: var(--w-text); font: 600 34px / 1 var(--w-serif); cursor: pointer; }
	.picture:hover { border-color: var(--w-accent); }
	.picture:focus-visible { outline: 2px solid var(--w-accent); outline-offset: 3px; }
	.picture img { width: 100%; height: 100%; object-fit: cover; }
	.picture small { position: absolute; inset: auto 0 0; padding: 4px 2px; background: color-mix(in srgb, var(--w-bg) 78%, transparent); color: var(--w-text); font: 400 11.5px / 1.3 var(--w-sans); }

	.cards { display: grid; gap: 10px; }
	.two { grid-template-columns: repeat(2, minmax(0, 1fr)); }
	.card { position: relative; display: grid; grid-template-columns: 24px minmax(0, 1fr); align-content: start; gap: 2px 14px; padding: 13px 14px; border: 1px solid var(--w-line); border-radius: var(--radius-md); background: var(--w-raise); cursor: pointer; }
	.card:hover { border-color: var(--w-line-strong); }
	.card:has(:checked) { border-color: var(--w-accent); box-shadow: inset 0 0 0 1px var(--w-accent); }
	.card:has(:focus-visible) { outline: 2px solid var(--w-accent); outline-offset: 2px; }
	.card input, .ladder input { position: absolute; width: 1px; height: 1px; margin: 0; opacity: 0; }
	.card :global(svg) { grid-row: span 2; margin-top: 1px; color: var(--w-accent); }
	.card b { font-weight: 500; }
	.card small { color: var(--w-mute); font-size: calc(13.5px * var(--w-fs, 1)); line-height: 1.45; }
	.tag { display: inline-block; margin-left: 8px; padding: 0 8px; border: 1px solid var(--w-line-strong); border-radius: 20px; color: var(--w-mute); font: 500 calc(11.5px * var(--w-fs, 1)) / 1.6 var(--w-sans); }
	.switch { display: flex; align-items: center; gap: 12px; margin-top: 16px; }
	.switch label { cursor: pointer; }
	.switch small { display: block; color: var(--w-mute); font: var(--w-t-small); }
	.ladder { display: grid; grid-template-columns: repeat(6, 1fr); margin: 6px 0 22px; }
	.ladder label { position: relative; display: grid; justify-items: center; gap: 10px; padding-top: 2px; color: var(--w-mute); font-size: calc(13.5px * var(--w-fs, 1)); text-align: center; cursor: pointer; }
	.ladder label::before { content: ''; z-index: 1; box-sizing: border-box; width: 18px; height: 18px; border: 2px solid var(--w-line-strong); border-radius: 50%; background: var(--w-bg); }
	.ladder label:not(:first-child)::after { content: ''; position: absolute; top: 10px; right: 50%; width: 100%; height: 2px; background: var(--w-line-strong); }
	.ladder .full::before, .ladder .full:not(:first-child)::after { border-color: var(--w-accent); background: var(--w-accent); }
	.ladder label:has(:checked) { color: var(--w-text); font-weight: 500; }
	.ladder label:has(:checked)::before { box-shadow: 0 0 0 5px color-mix(in srgb, var(--w-accent) 24%, transparent); }
	.ladder label:has(:focus-visible)::before { outline: 2px solid var(--w-text); outline-offset: 3px; }
	.say { margin: 0; padding: 14px 16px; border-radius: var(--radius-md); background: var(--w-raise); }

	.sum { display: grid; gap: 12px; }
	.sum section { border: 1px solid var(--w-line); border-radius: var(--radius-md); background: var(--w-raise); }
	.sum h2 { margin: 0; padding: 10px 14px 0; color: var(--w-mute); font: var(--w-t-caption); }
	.sum dl { margin: 0; padding: 2px 14px 6px; }
	.sum dl > div { display: grid; grid-template-columns: 120px minmax(0, 1fr) auto; gap: 12px; align-items: baseline; padding: 5px 0; border-bottom: 1px solid var(--w-line); }
	.sum dl > div:last-child { border: 0; }
	.sum dt { color: var(--w-mute); }
	.sum dd { margin: 0; overflow-wrap: anywhere; }
	.sum dd small { color: var(--w-mute); }
	.sum dd strong { color: var(--w-danger); font-weight: 500; }
	.sum dd img { width: 24px; height: 24px; margin-right: 8px; border-radius: 6px; vertical-align: -6px; }
	.sum ol { margin: 0; padding-left: 1.4em; }
	.under { display: block; margin-top: 2px; }
	.rest { max-width: 62ch; margin: 16px 0 0; color: var(--w-mute); font: var(--w-t-small); }

	@container (max-width: 940px) { .window { grid-template-columns: 220px minmax(0, 1fr); } .leaf { padding: 32px 30px 20px; } .parts { padding: 16px 8px; } }
	@container (max-width: 700px) {
		/* A phone: the house on top, cut off where its path begins, and the parts as a line below it. */
		.window { grid-template: 148px minmax(0, 1fr) / minmax(0, 1fr); position: fixed; inset: 0 0 auto; width: 100%; height: var(--fs-view, 100dvh); border: 0; border-radius: 0; box-shadow: none; }
		.art :global(.house) { inset: auto; top: -208px; left: 50%; width: auto; height: 410px; transform: translateX(-50%); }
		.parts { grid-auto-columns: 1fr; grid-auto-flow: column; gap: 6px; position: absolute; inset: auto 0 0; padding: 0 14px 7px; }
		.parts button { display: block; height: 26px; padding: 22px 0 0; opacity: 1; }
		.parts button:not(:disabled):hover { background: none; }
		.mark { display: none; }
		.label { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
		.dots { gap: 3px; }
		.dots i { flex: 1; height: 4px; border-radius: 4px; }
		.leaf { padding: 22px 18px 18px; }
		.leaf :global(h1) { font-size: calc(26px * var(--w-fs, 1)); }
		.hello :global(h1) { font-size: calc(32px * var(--w-fs, 1)); }
		.hello { align-content: start; }
		.two { grid-template-columns: minmax(0, 1fr); }
		.bar { padding: 12px 14px calc(12px + env(safe-area-inset-bottom, 0px)); }
		.bar :global(.w-btn) { min-height: 44px; }
		.field { max-width: none; }
		.sign { gap: 14px; }
		.picture { width: 76px; height: 76px; }
		.ladder { grid-template-columns: minmax(0, 1fr); margin-bottom: 16px; }
		.ladder label { grid-template-columns: 20px 1fr; justify-items: start; align-items: center; min-height: 44px; padding: 0; font-size: calc(15px * var(--w-fs, 1)); text-align: start; }
		.ladder label:not(:first-child)::after { top: -50%; right: auto; left: 8px; width: 2px; height: 100%; }
		.sum dl > div { grid-template-columns: 84px minmax(0, 1fr) auto; gap: 8px; }
		.link { padding-block: 8px; }
	}
	/* Hardly any height left, because the keyboard is open or the phone lies on its side: the page needs it more than the house. */
	/* "Build my server" is long in some languages, and the line at the top shows where it is. */
	@container (max-width: 359.9px) { .bar.long .count { display: none; } }
	@container (max-width: 700px) and (max-height: 560px) { .window { grid-template-rows: 62px minmax(0, 1fr); } .art :global(.house) { top: -246px; } .leaf { padding-top: 14px; } .leaf :global(.sub) { margin-bottom: 14px; } .bar { padding-block: 8px; } }
	@container (min-width: 700.1px) and (max-height: 470px) { .leaf { padding-top: 18px; } .leaf :global(.sub) { margin-bottom: 14px; } .bar { padding-block: 8px; } }
</style>
