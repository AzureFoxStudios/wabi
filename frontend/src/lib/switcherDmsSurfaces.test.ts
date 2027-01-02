import { describe, expect, test } from 'bun:test';
import { SERVER_RAIL_WIDTHS } from './railFrame';
import { readFileSync } from 'node:fs';
import { inEnglish } from '../lib/i18n/sourceEnglish';

// Server switcher, server rail, DMs hub and DM conversations (design contract §8.1, §8.10, §9.2).
const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

/** Applies one pattern until the text stops changing (a single pass can leave nested remnants). */
function stripAll(text: string, pattern: RegExp): string {
	let previous: string;
	let current = text;
	do {
		previous = current;
		current = current.replace(pattern, '');
	} while (current !== previous);
	return current;
}

const withoutComments = (css: string) => stripAll(css, /\/\*[^]*?\*\//);
/** The template part of a component: everything after its instance script. */
const markupOf = (svelte: string) => svelte.slice(svelte.lastIndexOf('</script>') + '</script>'.length);
/** The template without its <style> block or HTML comments. */
const templateOf = (svelte: string) => {
	const markup = markupOf(svelte);
	const styleAt = markup.indexOf('<style>');
	return stripAll(styleAt >= 0 ? markup.slice(0, styleAt) : markup, /<!--[^]*?-->/);
};

describe('switcher and rail stylesheets are on roles', () => {
	// Regression: the folder's list was drawn inside the rail's scroller, which cut it off at the rail's edge.
	test('a rail folder opens the app menu, never a box inside the scrolling list', () => {
		const rail = templateOf(read('../lib/components/ServerRail.svelte'));
		const list = rail.slice(rail.indexOf('<div class="rail-list">'), rail.indexOf('<div class="rail-foot">'));
		expect(list).not.toMatch(/popout|w-pop|<ContextMenu/);
		expect(rail.slice(rail.indexOf('</aside>'))).toContain('<ContextMenu');
		expect(withoutComments(read('../styles/components/server-rail.css'))).not.toContain('popout');
	});

	test('the frame reserves exactly the width the rail draws', () => {
		const css = withoutComments(read('../styles/components/server-rail.css'));
		const drawn = (selector: string) => Number(css.match(new RegExp(`${selector.replaceAll('.', '\\.')}\\s*\\{[^}]*\\bwidth: (\\d+)`))?.[1]);
		expect(SERVER_RAIL_WIDTHS).toEqual({ full: drawn('\n.server-rail'), 'icons-only': drawn('.density-icons-only'), hidden: drawn('.density-hidden') } as never);
		expect(read('../lib/components/MainLayout.svelte')).toContain('SERVER_RAIL_WIDTHS[$railDensity]');
	});
});

describe('DMs hub', () => {
	const hub = read('../lib/components/DmHub.svelte');

	test('the hub never words an envelope as a privacy claim', () => {
		expect(hub).not.toContain("'Encrypted message'");
	});
});

describe('starting a conversation: a failure is said in words, not in the server’s own text', () => {
	for (const name of ['DMTab', 'DmHub', 'UserListTabImpl']) {
		test(name, () => {
			const source = read(`../lib/components/${name}.svelte`);
			expect(source).toMatch(/\$_\(dmRefusalKey\([\w.]+\) \?\? 'dm_hub\.pending_failed'\)/);
			expect(source).not.toMatch(/\$_\(refusal\) : /);
		});
	}
});

describe('DM conversations: truthful privacy, no raw errors, no jargon', () => {
	for (const file of ['../lib/components/DmConversationView.svelte', '../lib/components/DMMessageView.svelte']) {
		const source = read(file);
		const template = templateOf(source);
		const name = file.split('/').pop();

		test(`${name} never shows a raw Error.message`, () => {
			expect(source).not.toMatch(/e2eeError\s*=\s*error instanceof Error \? error\.message/);
			expect(source).toContain('dmEncryptionError(action, error)');
		});

		test(`${name} says "experimental" wherever it offers encryption, and the lifetime in the §9.2 words`, () => {
			expect(source).not.toContain('Encrypt new messages');
			expect(inEnglish(source)).toContain("'Turn on experimental encryption'");
			expect(source).not.toContain("'until deleted'");
		});

		test(`${name} has no E2EE wording, legacy privacy pills or left-barred gate`, () => {
			expect(template).not.toMatch(/E2EE/);
			expect(template).not.toContain('Encrypted · experimental');
			expect(template).not.toContain('New messages encrypted');
			expect(source).toContain('dmSendGate(e2eeStatus, missingDeviceLabel, noKey ? null : aiWords)');
		});

		test(`${name} starts another conversation without the last one's error`, () => {
			const onSwitch = [...source.matchAll(/^([ \t]*)\$: if \(channelId\b.*\{\n([^]*?)\n\1\}/gm)].map((match) => match[2]).join('\n');
			expect(onSwitch).toContain('e2eeError = null;');
		});

		// "Readable by default" acts without a click. With one busy flag per conversation a switch re-runs it,
		// and for a moment the status in hand is still that of the conversation before.
		test(`${name} settles a pause only on the status of the conversation on screen`, () => {
			expect(source.match(/settleGateAutomatically\((?!status:)[^,]*/g)).toEqual(['settleGateAutomatically(statusChannelId === channelId ? e2eeStatus : null']);
			expect(source).toMatch(/statusChannelId = (\w+);\s*e2eeStatus = cachedE2eeStatus\(\1\)/);
			expect(source).not.toMatch(/e2eeBusy = (true|false)/);
		});

		test(`${name} brings what this person sends into view, and keeps the newest message there`, () => {
			expect(source).toMatch(/isOwnMessage\(newest, \$currentUser\)[^\n]*followLatest = true;/);
			expect(template).toContain('use:followGrowth={() => followLatest}');
			expect(template).toContain('canWrite={!sendGate}');
		});

		test(`${name} says what stands around the messages in the language of the app`, () => {
			expect(template.match(/\b(?:text|label|triggerLabel|heading|aria-label|title|placeholder|emptyStateActionLabel)="[^"{]*[A-Za-z]{2}[^"{]*"/g)).toBeNull();
			expect(template.match(/[>}]\s*[A-Z][a-z]+ ?[a-z]*[^<>{}=]*(?=[<{])/g)).toBeNull();
			for (const helper of ['dmRetentionOptions', 'dmRetentionPhrase', 'dmRetentionControlLabel']) {
				for (const [call] of source.matchAll(new RegExp(`${helper}\\([^)]*\\)`, 'g'))) expect(call).toContain('$_');
			}
		});

		test(`${name} can ask for a payment and quote a name`, () => {
			expect(template).toContain('onOpenPaymentSheet={openPaymentSheet}');
			expect(template).not.toContain('onQuickMention={() => {}}');
		});
	}

	test('"Request payment" from the People list is taken up by the conversation in the middle', () => {
		const view = read('../lib/components/DmConversationView.svelte');
		expect(view).toMatch(/askForMoney\(\$pendingConversationPaymentLaunch, isGroup \? null : otherUser\)/);
		expect(read('../lib/components/MainLayout.svelte')).toMatch(/<DmConversationView context="center"[^>]*on:openSettings=/);
	});

	test('the old wallpaper can be switched off where it is drawn', () => {
		const panel = read('../lib/components/DMMessageView.svelte');
		if (panel.includes('lineDmAddonStore')) expect(panel).toContain('setLineDmAddonEnabled(!$lineDmAddonStore.enabled)');
	});

	test('the center-stage header carries the seal chip from PrivacyBadge, with call actions', () => {
		const view = templateOf(read('../lib/components/DmConversationView.svelte'));
		expect(view).toMatch(/<PrivacyBadge\s+variant="popover-trigger"\s+input=\{\{ channelType: isGroup \? 'group' : 'dm', policy: e2eeStatus \}\}/);
	});
});
