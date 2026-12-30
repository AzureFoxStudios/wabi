// The ways to the main screens, on a computer and on a phone, the way a person goes there.
import { view as projectTab } from '../project-view.mjs';
import { WORKSPACES, openDmConversation, openDmHub, openWorkspace } from '../smoke-shell.mjs';
import { settle } from './camera.mjs';

/** The first opening of a screen compiles it, which takes long on a busy computer. */
const FIRST = { timeout: 90_000 };
/** Work screens by the names people see, and what the app calls them. */
const WORK = { ...Object.fromEntries(Object.values(WORKSPACES).map(({ label, view }) => [label, view])), Activity: 'notifications', Documents: 'documents', Sheets: 'sheets', Present: 'present' };

/** A wrong name is said at once, together with the right ones. */
const pick = (known, name, kind) => {
	if (!Object.hasOwn(known, name)) throw new Error(`There is no ${kind} "${name}". There are ${Object.keys(known).join(', ')}.`);
	return known[name];
};

/** `open` for one page: `open.room('general')`, `open.project('Calendar')` … Each ends when the screen is there and stands still. */
export function screensOf(page, world) {
	const phone = page.viewportSize().width <= 768;
	const seen = (selector) => page.locator(selector).filter({ visible: true });
	const tap = (nav) => page.locator(`.mnav-tab[data-nav="${nav}"]`).click();
	/** What lies over the app goes first: Settings, a profile, the Server Center, a panel on the phone. */
	const uncover = async () => {
		const dialog = seen('[role="dialog"]').first();
		for (let tries = 0; tries < 3 && await dialog.isVisible(); tries++) {
			await page.keyboard.press('Escape');
			await dialog.waitFor({ state: 'hidden', timeout: 2000 }).catch(() => {});
		}
		for (const leave of ['.admin-back-btn', '.mobile-right-overlay.visible [aria-label^="Close "]']) if (await seen(leave).count()) await seen(leave).first().click();
	};
	/** Work screens want the room of the panel beside them. */
	const closePanel = async () => { for (const panel = seen('[data-panel-id][aria-pressed="true"]'); await panel.count();) await panel.first().click(); };

	const ways = {
		/** The page of the server itself. */
		async home() {
			if (phone) await tap('channels');
			await seen('.sb-home').click();
			await page.locator('.server-hub').waitFor(FIRST);
		},
		/** A room by its name. */
		async room(name) {
			const id = pick(world.rooms, name, 'room');
			if (phone) await tap('channels');
			await seen(`.channel-item[data-channel-id="${id}"] .channel-btn`).click();
			await page.locator('.stage-bar, .project-tabs').first().waitFor(FIRST);
		},
		/** A page of the project Driftwood: Board, Calendar, Discussion, Decisions … */
		async project(name = 'Board') {
			await ways.room('Driftwood');
			await page.locator('.project-tabs').waitFor(FIRST);
			await closePanel();
			await projectTab(page, name);
		},
		/** A private chat: with a person ("Nora Ellis") or a group ("Secret level"). Without a name: the list of them. */
		async chat(name) {
			if (name) await openDmConversation(page, pick(world.rooms, name, 'private chat'));
			else await openDmHub(page);
		},
		/** Activity, Files, Whiteboard, Media, Calls, Map, My Planner, Notes, Reader, 3D viewer, Documents, Sheets or Present. */
		async workspace(name) {
			await openWorkspace(page, { view: pick(WORK, name, 'work screen'), label: name });
			await closePanel();
		},
		/** A page of Settings by its name, and one of its parts. */
		async settings(name = 'Appearance', part) {
			if (phone) {
				await tap('you');
				await page.evaluate(() => dispatchEvent(new CustomEvent('wabi:open-settings')));
			} else await page.getByRole('button', { name: 'Settings', exact: true }).click();
			const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
			await settings.getByRole('tab', { name, exact: true }).click(FIRST);
			if (part) await settings.getByRole('tab', { name: part, exact: true }).click();
		},
		/** A page of the Server Center: Overview, Moderation, People, Roles … Only for staff: look = { as: 'mira' }. */
		async admin(name = 'Overview') {
			await ways.settings('Admin');
			await page.locator('.admin-launcher .admin-destination').first().click(FIRST);
			await page.locator('.admin-center-stage nav').getByRole('button', { name, exact: true }).click(FIRST);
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
			await seen('.prow-shell').filter({ hasText: name }).locator('.prow').first().click(FIRST);
			await page.locator('.popout-container .pop-open').click();
			await page.locator('.popout-container .pp').waitFor(FIRST);
		}
	};
	return Object.fromEntries(Object.entries(ways).map(([name, go]) => [name, async (...where) => {
		await uncover();
		await go(...where);
		await page.mouse.move(-1, -1); // or what was pressed last stays lit
		await settle(page);
	}]));
}
