// The ways to the main screens, on a computer and on a phone, the way a person goes there.
import { MENUS, view as projectTab } from '../project-view.mjs';
import { WORKSPACES, openDmConversation, openDmHub, openWorkspace } from '../smoke-shell.mjs';
import { settle } from './camera.mjs';
import { fillOwnThings } from './world.mjs';

/** The first opening of a screen compiles it, which takes long on a busy computer. */
const FIRST = { timeout: 90_000 };
/** Work screens by the names people see, and what the app calls them. */
const WORK = { ...Object.fromEntries(Object.values(WORKSPACES).map(({ label, view }) => [label, view])), Watch: 'watch', Activity: 'notifications', Documents: 'documents', Sheets: 'sheets', Present: 'present' };

/** A wrong name is said at once, together with the right ones. */
const check = (known, name, kind) => {
	if (!known.includes(name)) throw new Error(`There is no ${kind} "${name}". There are ${known.join(', ') || 'none'}.`);
};
const pick = (known, name, kind) => {
	check(Object.keys(known), name, kind);
	return known[name];
};
/** What stands on these buttons, without their icons and marks. */
const words = (buttons) => buttons.evaluateAll((all) => all.map((one) => (one.querySelector('span:not([aria-hidden])') ?? one).textContent.trim()));
/** Presses the one with this name. */
const pressNamed = async (buttons, name, kind) => {
	const known = await words(buttons);
	check(known, name, kind);
	await buttons.nth(known.indexOf(name)).click();
};

/** The pages of the project Driftwood. Where the row is tight some of them stand under "More". */
export const PROJECT_PAGES = ['Board', 'Calendar', 'Catch up', 'Discussion', ...MENUS.flatMap(([, ...pages]) => pages)];

/** `open` for the page of this person: `open.room('general')`, `open.project('Calendar')` … Each ends when the screen is there and stands still. */
export function screensOf(page, world, who) {
	const phone = page.viewportSize().width <= 768;
	const seen = (selector) => page.locator(selector).filter({ visible: true });
	const tap = (nav) => page.locator(`.mnav-tab[data-nav="${nav}"]`).click();
	/** A window between a phone and a computer folds the list of rooms away, and it opens over the page. */
	const list = (open) => seen(`.compact-sidebar-toggle[aria-expanded="${open}"]`);
	const foldList = async () => { if (await list(true).count()) await list(true).click({ timeout: 2000 }).catch(() => {}); }; // or it just did so by itself
	/** What lies over the app goes first: a menu, Settings, a profile, a search, the Server Center, the list of rooms, a panel on the phone. */
	const uncover = async () => {
		const over = seen('[role="dialog"], [role="alertdialog"], [role="menu"], .stage-search.open').first();
		for (let tries = 0; tries < 5 && await over.isVisible(); tries++) {
			const search = seen('.stage-search.open input');
			if (await search.count()) await search.focus();
			await page.keyboard.press('Escape');
			await over.waitFor({ state: 'hidden', timeout: 1500 }).catch(() => {});
		}
		// Leaving the set-up of a new server leads to Admin.
		if (await seen('.owner-setup').count()) {
			await seen('.owner-setup .leave button:last-child').first().click();
			await seen('.admin-back-btn').first().waitFor(FIRST);
		}
		for (const leave of ['.admin-back-btn', '.mobile-right-overlay.visible [aria-label^="Close "]']) if (await seen(leave).count()) await seen(leave).first().click();
		await foldList();
	};
	/** Work screens want the room of the panel beside them. */
	const closePanel = async () => { for (const panel = seen('[data-panel-id][aria-pressed="true"]'); await panel.count();) await panel.first().click(); };

	/** The voice room whose stage was opened last. */
	let sitsIn;
	const ways = {
		/** The list of rooms. A computer always shows it. */
		async rooms() {
			if (phone && !await seen('.channel-sidebar-container.mobile-visible').count()) await tap('channels');
			else if (await list(false).count()) await list(false).click();
		},
		/** The page of the server itself. */
		async home() {
			await ways.rooms();
			await seen('.sb-home').click();
			await page.locator('.server-hub').waitFor(FIRST);
		},
		/** A room by its name. In a voice room you sit down, and its stage opens. */
		async room(name) {
			const room = `.channel-item[data-channel-id="${pick(world.rooms, name, 'room')}"]`, button = seen(`${room} .channel-btn`), stage = page.locator('.cstage');
			const press = async () => { await ways.rooms(); await button.click(); };
			await ways.rooms();
			if (!await page.locator(`${room}.voice-channel-item`).count()) {
				await press();
				await page.locator(`${room} [aria-current]`).first().waitFor({ ...FIRST, state: 'attached' });
				return page.locator('.stage-bar, .project-tabs').first().waitFor(FIRST);
			}
			// The first click joins, the next one opens the stage, and one more closes it again.
			if (!await page.locator(`${room}.connected`).count()) await press();
			await page.locator(`${room}.connected`).first().waitFor({ ...FIRST, state: 'attached' });
			if (sitsIn === name && await stage.isVisible()) await press();
			await press();
			sitsIn = name;
			await stage.waitFor(FIRST);
		},
		/** A page of the project Driftwood: Board, Calendar, Discussion, Decisions … */
		async project(name = 'Board') {
			await ways.room('Driftwood');
			await page.locator('.project-tabs').waitFor(FIRST);
			check(PROJECT_PAGES, name, 'page of the project');
			await closePanel();
			await projectTab(page, name);
		},
		/** A private chat: with a person ("Nora Ellis") or a group ("Secret level"). Without a name: the list of them. */
		async chat(name) {
			if (name) await openDmConversation(page, pick(world.chats, name, 'private chat'));
			else await openDmHub(page);
		},
		/** Activity, Files, Whiteboard, Media, Calls, Watch, Map, My Planner, Notes, Reader, 3D viewer, Documents, Sheets or Present. */
		async workspace(name) {
			if (who === 'theo' && ['Notes', 'My Planner'].includes(name)) await fillOwnThings(page);
			await openWorkspace(page, { view: pick(WORK, name, 'work screen'), label: name });
			await closePanel();
		},
		/** A page of Settings by its name, and one of its parts. */
		async settings(name = 'Appearance', part) {
			if (phone) await tap('you');
			const button = page.getByRole('button', { name: 'Settings', exact: true });
			if (!phone && await button.isVisible()) await button.click();
			else await page.evaluate(() => dispatchEvent(new CustomEvent('wabi:open-settings')));
			const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
			const pages = settings.locator('.settings-nav__item');
			await pages.first().waitFor(FIRST);
			await pressNamed(pages, name, 'page of Settings');
			if (part) await pressNamed(settings.locator('.settings-parts__tab'), part, `part of ${name}`);
		},
		/** A page of the Server Center: Overview, Moderation, People, Roles … Only for staff: look = { as: 'mira' }. */
		async admin(name = 'Overview') {
			await ways.settings('Admin');
			await page.locator('.admin-launcher .admin-destination').first().click(FIRST);
			const pages = page.locator('.admin-center-stage nav button');
			await pages.first().waitFor(FIRST);
			await pressNamed(pages, name, 'page of the Server Center');
		},
		/** The big profile of somebody, by their short name. */
		async profile(who = 'sofia') {
			const { name } = pick(world.people, who, 'person');
			if (phone) {
				if (!await seen('.stage-people').count()) await ways.room('general');
				await seen('.stage-people').click();
			} else {
				const people = page.locator('[data-panel-id="users"]');
				if (await people.getAttribute('aria-pressed') !== 'true') await people.click();
			}
			const row = seen('.prow-shell').filter({ hasText: name }), offline = seen('.people-head-toggle[aria-expanded="false"]');
			await seen('.prow-shell').first().waitFor(FIRST);
			if (!await row.count() && await offline.count()) await offline.click(); // who isn't here is folded away
			await row.locator('.prow').first().click(FIRST);
			await page.locator('.popout-container .pop-open').click();
			await page.locator('.popout-container .pp').waitFor(FIRST);
		}
	};
	return Object.fromEntries(Object.entries(ways).map(([name, go]) => [name, async (...where) => {
		await uncover();
		await go(...where);
		if (name !== 'rooms') await foldList();
		await page.mouse.move(-1, -1); // or what was pressed last stays lit
		await settle(page);
	}]));
}
