import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { inEnglish } from './i18n/sourceEnglish';

// Contract: design spec §7.10 (folio), §7.23 (stage masthead), §8.2 (one persistent masthead for
// every center-stage workspace), §8.10 (DM header) and critiques header-nav#1-#18, beta-sweep#1,
// office-docs#1. Sources are read as text, like controlsKitCss.test.ts, so a regression fails
// without a browser; the folio's bar logic (the module script of WorkspaceViewBar.svelte) is
// transpiled on its own and run.

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

const skin = read('../styles/surfaces/stagebar.css');
const folio = read('./components/WorkspaceViewBar.svelte');
const chatHeader = read('./components/chat/ChatHeader.svelte');
const mainLayout = read('./components/MainLayout.svelte');

interface Rule {
	selectors: string[];
	body: string;
	/** Enclosing at-rule preludes, outermost first. */
	context: string[];
}

/** Comments out, by scanning (no regex replace over markup or styles). */
function withoutComments(source: string): string {
	let out = '';
	let index = 0;
	while (index < source.length) {
		const start = source.indexOf('/*', index);
		if (start < 0) {
			out += source.slice(index);
			break;
		}
		out += source.slice(index, start);
		const end = source.indexOf('*/', start + 2);
		index = end < 0 ? source.length : end + 2;
	}
	return out;
}

function splitSelectors(list: string): string[] {
	const parts: string[] = [];
	let depth = 0;
	let current = '';
	for (const ch of list) {
		if (ch === '(') depth++;
		if (ch === ')') depth--;
		if (ch === ',' && depth === 0) {
			parts.push(current.trim());
			current = '';
		} else {
			current += ch;
		}
	}
	parts.push(current.trim());
	return parts.filter(Boolean);
}

/** A small rule reader that follows nested at-rule blocks. */
function rules(source: string): Rule[] {
	const css = withoutComments(source);
	const out: Rule[] = [];
	const stack: string[] = [];
	let buffer = '';
	for (const ch of css) {
		if (ch === '{') {
			const prelude = buffer.trim().split(/\s+/).join(' ');
			buffer = '';
			if (prelude.startsWith('@')) {
				stack.push(prelude);
				continue;
			}
			stack.push(`rule:${prelude}`);
			continue;
		}
		if (ch === '}') {
			const top = stack.pop();
			if (top?.startsWith('rule:')) {
				out.push({
					selectors: splitSelectors(top.slice(5)),
					body: buffer.trim(),
					context: stack.filter((entry) => entry.startsWith('@'))
				});
			}
			buffer = '';
			continue;
		}
		if (ch === ';' && !stack.at(-1)?.startsWith('rule:')) {
			buffer = '';
			continue;
		}
		buffer += ch;
	}
	return out;
}

const skinRules = rules(skin);
const declarations = (rule: Rule) =>
	rule.body
		.split(';')
		.map((entry) => entry.trim())
		.filter(Boolean)
		.map((entry) => {
			const colon = entry.indexOf(':');
			return { property: entry.slice(0, colon).trim(), value: entry.slice(colon + 1).trim() };
		});

/** The text between two markers, found with indexOf (no regex over markup). */
function between(source: string, open: string, close: string): string {
	const start = source.indexOf(open);
	if (start < 0) return '';
	const end = source.indexOf(close, start + open.length);
	return end < 0 ? '' : source.slice(start + open.length, end);
}

describe('stagebar.css: the folio never moves under the pointer', () => {
	test('hover and focus change colour or the ring only, never size, spacing or type', () => {
		const geometry = /^(width|min-width|max-width|height|padding|padding-inline|padding-block|margin|margin-inline|margin-inline-start|gap|font|font-size|font-weight|letter-spacing|transform|scale|translate|inset|inset-inline)$/;
		const interactive = skinRules.filter((rule) =>
			rule.selectors.some((selector) => /w-folio/.test(selector) && /:(hover|focus|focus-visible|focus-within)\b/.test(selector))
		);
		expect(interactive.length).toBeGreaterThan(0);
		for (const rule of interactive) {
			for (const { property } of declarations(rule)) {
				expect(geometry.test(property), `${rule.selectors.join(', ')} sets ${property}`).toBe(false);
			}
		}
	});
});

describe('stagebar.css: role-only skin', () => {
	test('every text size respects --w-fs (type tokens or calc(* var(--w-fs)))', () => {
		for (const rule of skinRules) {
			for (const { property, value } of declarations(rule)) {
				if (property === 'font-size') expect(value, rule.selectors.join(', ')).toContain('var(--w-fs)');
				if (property === 'font' && !value.startsWith('var(--w-t-')) expect(value, rule.selectors.join(', ')).toContain('var(--w-fs)');
			}
		}
	});
});

describe('the sidebar DMs and Friends rows put the DM hub on center stage', () => {
	test('both hub entry points select the messages view, whatever workspace was showing', () => {
		// Regression (w1-call-shell follow-up verify): from Calls, the sidebar DMs row set
		// activeView 'dm' but left Calls on stage, because the center stage shows the DM hub only
		// while $activeWorkspaceView is 'messages'.
		for (const fn of ['function selectMessagesHub(', 'function openFriendsHub(']) {
			const body = between(mainLayout, fn, '\n\t}\n');
			expect(body).toContain("selectWorkspaceView('messages');");
			expect(body).toContain("activeView = 'dm';");
		}
	});
});

describe('one persistent masthead (MainLayout → StageBar → folio)', () => {
	// Regression (round 3 handoff): the companion's "Open in center stage" for DMs sends
	// preserveRightPanel: true and unpins only its own panel. The DM branch of wabi:navigate
	// closed the whole right panel anyway, so every other pin went with it.
	test('wabi:navigate keeps the companion when asked, for chat and for DMs alike', () => {
		const handler = between(mainLayout, 'function handleWabiNavigate(event: Event): void {', 'function handleMobilePopState');
		expect(handler.length).toBeGreaterThan(0);
		const chatBranch = between(handler, "if (detail.view === 'chat') {", 'return;');
		const dmBranch = between(handler, "if (detail.view === 'dm' || detail.view === 'messages') {", 'return;');
		expect(chatBranch.length).toBeGreaterThan(0);
		expect(dmBranch.length).toBeGreaterThan(0);
		for (const branch of [chatBranch, dmBranch]) {
			expect(branch).toContain('if (detail.preserveRightPanel !== true) layoutStore.closeRightPanel();');
			// No unconditional close beside the guarded one.
			expect(branch.split('layoutStore.closeRightPanel()').length - 1).toBe(1);
		}
		// Without the flag the DM route still closes the companion, as before.
		expect(dmBranch).toContain('layoutStore.openCenterDm(detail.channelId, detail.otherUser ?? null);');
	});
});

describe('the folio markup (WorkspaceViewBar.svelte)', () => {
	test('My Planner states its locality once, in the sheet and tooltip detail (§8.12, §9.3)', () => {
		expect(folio).toContain("$businessSyncAvailable === true ? 'Synced to server' : 'Only you · this device'");
		expect(folio).not.toContain('personal tasks, journal & calendar');
	});
});

describe('the folio bar logic (module script of WorkspaceViewBar.svelte)', () => {
	type Key = string;
	type View = { id: Key; group: string; tier: number; bar: boolean; preview?: boolean; addon?: string };
	let FOLIO_VIEWS: View[];
	let folioBarIds: (choices: { pinned: Key[]; removed: Key[] }, addons: { sheets: boolean; present: boolean }) => Key[];
	let readFolioChoices: (server: string) => { pinned: Key[]; removed: Key[] };
	let folioFitOrder: (shown: Key[]) => Key[];
	let directory = '';
	const store = new Map<string, string>();

	beforeAll(async () => {
		const start = folio.indexOf('<script module lang="ts">');
		const source = between(folio.slice(start), '<script module lang="ts">', '</script>');
		expect(source.length).toBeGreaterThan(0);
		const js = new Bun.Transpiler({ loader: 'ts' }).transformSync(source);
		directory = mkdtempSync(join(tmpdir(), 'wabi-folio-'));
		const path = join(directory, 'folio.mjs');
		writeFileSync(path, js);
		(globalThis as { localStorage?: unknown }).localStorage = {
			getItem: (key: string) => store.get(key) ?? null,
			setItem: (key: string, value: string) => void store.set(key, value)
		};
		({ FOLIO_VIEWS, folioBarIds, readFolioChoices, folioFitOrder } = await import(pathToFileURL(path).href));
	});

	afterAll(() => {
		if (directory) rmSync(directory, { recursive: true, force: true });
		delete (globalThis as { localStorage?: unknown }).localStorage;
	});

	const none = { pinned: [], removed: [] };

	test('default bar, in groups: this channel · community · yours · office', () => {
		expect(folioBarIds(none, { sheets: true, present: true })).toEqual([
			'messages', 'files', 'whiteboard', 'voice', 'watch', 'notifications', 'lore', 'planner', 'notes', 'documents', 'sheets', 'present'
		]);
	});

	test('Sheets and Present join the bar only while their add-on is on for this device', () => {
		expect(folioBarIds(none, { sheets: false, present: false })).not.toContain('sheets');
		expect(folioBarIds(none, { sheets: false, present: false })).not.toContain('present');
		expect(folioBarIds(none, { sheets: true, present: false })).toContain('sheets');
		expect(folioBarIds({ pinned: ['present'], removed: [] }, { sheets: false, present: false })).not.toContain('present');
	});

	test('tiers follow §7.10', () => {
		// Documents stays on the bar in every contract tier; only the narrow-tablet guard moves it.
		// Media, Reader, 3D viewer and Map live in More until pinned; once pinned no tier moves
		// them (a pin that a tier hid at once would tick the row and change nothing on the bar).
		expect(FOLIO_VIEWS.filter((view) => !view.bar).every((view) => view.tier === 0)).toBe(true);
	});

	test('pins and removals change the bar; Chat can never leave it', () => {
		const ids = folioBarIds({ pinned: ['map'], removed: ['notes', 'messages'] }, { sheets: false, present: false });
		expect(ids).toContain('map');
		expect(ids).not.toContain('notes');
		expect(ids[0]).toBe('messages');
		// A pinned view takes its group's place in bar order.
		expect(ids.indexOf('map')).toBeGreaterThan(ids.indexOf('lore'));
		expect(ids.indexOf('map')).toBeLessThan(ids.indexOf('planner'));
	});

	test('fit order: tiered defaults first (widest tier, right to left), then pins, then the rest; never Chat', () => {
		// The full ≥1000 bar with Map pinned, as the fit pass sees it at 125% text.
		const shown = ['messages', 'files', 'whiteboard', 'voice', 'notifications', 'lore', 'map', 'planner', 'notes', 'documents', 'sheets', 'present'];
		expect(folioFitOrder(shown)).toEqual([
			'lore', 'whiteboard', 'present', 'sheets', 'files', 'notes', 'notifications', 'documents', 'map', 'planner', 'voice'
		]);
		// What the 700–879 tier leaves (Chat | Calls Activity | My Planner Notes | Documents).
		expect(folioFitOrder(['messages', 'voice', 'notifications', 'planner', 'notes', 'documents'])).toEqual([
			'notes', 'notifications', 'documents', 'planner', 'voice'
		]);
		expect(folioFitOrder(['messages'])).toEqual([]);
	});

	test('stored choices are read per server and unknown ids or broken JSON are ignored', () => {
		store.set('wabi:folio-bar:v1:https://a.example', JSON.stringify({ pinned: ['map', 'nope', 3], removed: ['files'] }));
		store.set('wabi:folio-bar:v1:https://b.example', '{not json');
		expect(readFolioChoices('https://a.example')).toEqual({ pinned: ['map'], removed: ['files'] });
		expect(readFolioChoices('https://b.example')).toEqual({ pinned: [], removed: [] });
		expect(readFolioChoices('https://c.example')).toEqual({ pinned: [], removed: [] });
	});
});

describe('row A for channels and DMs (chat/ChatHeader.svelte)', () => {
	test('chips are words: no emoji, and no lock glyph standing for retention or spoilers', () => {
		for (const glyph of ['🔒', '👁', '📦', '✕', '⋯']) expect(chatHeader).not.toContain(glyph);
		expect(chatHeader).not.toContain('retention-channel-badge');
		expect(chatHeader).not.toContain("'Live session'");
		expect(chatHeader).not.toContain("'Keep forever'");
	});

	test('DM and group privacy is the one PrivacyBadge chip; channels leave privacy to the colophon', () => {
		expect(chatHeader).toContain('<PrivacyBadge');
		expect(chatHeader).toContain("const privacyInput = $derived({ channelType: isGroup ? 'group' : 'dm', policy: e2eeStatus });");
		expect(chatHeader).toContain('input={privacyInput}');
		expect(chatHeader).not.toMatch(/Encryption · experimental|'Server-readable'/);
	});

	test('channel retention is said once per screen: the composer colophon where it shows the channel, else this chip', () => {
		// w1-composer: a mounted composer colophon holds its channel; row A then leaves retention to it.
		expect(chatHeader).toContain('!colophonCarriesRetention && retentionChipVisible(privacySummary)');
		const chip = between(chatHeader, '{#if retention}', '{/if}');
		expect(chip).not.toMatch(/\block|private/i);
		// About this channel carries it too, so the phone bar (no chip room) can reach it.
		expect(inEnglish(chatHeader)).toContain('<dt>Messages kept</dt>');
		// The colophon reads the summary this header publishes, only for its own channel.
	});

	test('phone DM bar: the name keeps its 96px; the seal, Voice call and Video call move into ⋯', () => {
		// Markup: on the phone the lead holds avatar + name only, the actions only search + ⋯.
		// ⋯ on the phone: the privacy state first (every word from privacyState.ts), then the calls.
		const phoneRows = between(chatHeader, 'if (conversation && phone && privacy) {', "items.push({ id: 'phone-sep', type: 'separator' });");
		expect(phoneRows).toContain("id: 'privacy', label: words.word, icon: words.glyph, seal: true");
		expect(phoneRows).toContain('onSelect: () => void tick().then(openPrivacy)');
		expect(phoneRows).not.toMatch(/'(Secure|End-to-end encrypted|E2EE)'/);
		// The same state the desktop chip shows opens the same popover, anchored to ⋯.
		expect(chatHeader).toContain('const privacy = $derived(conversation ? resolvePrivacySubject({ input: privacyInput }).state : null);');
		const popover = between(chatHeader, '{#if conversation && phone && privacy}', '{/if}');
		expect(popover).toContain('<PrivacyPopover');
		expect(popover).toContain('state={privacy}');
		// The content-rules tag has no room either: ⋯'s one-line context carries it, and below an
		// 880 stage the row drops it before anything clips.

		// CSS: the lead never shrinks below avatar + 96px (or its own width), and gives way first.
		// The DM floor is set where no stronger selector overrides it (the :not() rule sets none).
		// The avatar steps aside when the stage cannot hold avatar + 96px name + "Chat" + search + ⋯
		// at the current text size (round 3: a px container query kept it at 150% text on a 360
		// phone and squeezed the label to "C…"). The floor follows the avatar.
		// Then the "Chat ▾" label takes an ellipsis; its full name is in the aria-label.
		// The call state stays a live region on the phone: visually hidden, never display: none.
	});

	test('the masthead privacy summary is cleared when the header unmounts', () => {
		const effect = between(chatHeader, 'privacySummaryStore.set(value);', '});');
		expect(effect).toContain('if (get(privacySummaryStore) === value) privacySummaryStore.set(null);');
	});

	test('the DM seal follows the same room-status watcher as the composer colophon', () => {
		// A failed request is asked again (2 s, 4 s, 8 s) instead of leaving "Checking privacy…" for
		// good, and a server-readable choice made elsewhere reaches the seal within one poll, so
		// the masthead never says "Encryption pending" under a colophon that says otherwise
		// (w1-composer recheck). The watcher's timing is tested in composerRoomStatus.test.ts.
		expect(chatHeader).toContain("import { watchComposerRoomStatus, type RoomStatusSocket } from './composerRoomStatus';");
		expect(chatHeader).toContain('watchComposerRoomStatus<E2eeRoomStatus>({');
		expect(chatHeader).toContain('refresh: refreshE2eeStatus,');
		expect(chatHeader).toContain('cached: cachedE2eeStatus,');
		expect(chatHeader).toContain('return () => watch.dispose();');
		expect(chatHeader).not.toContain('e2eeRefresh');
	});
});
