// The walk of the tour (tour.mjs): every main screen once, in the order a person meets them. A computer and a
// phone take the same walk. The pages of Settings and of the Server Center, and the panels beside the stage, are
// read from the app itself, so a new one is on the tour without a line here. A new page of a project is found too,
// and stands there as blocked until ../project-view.mjs or screens.mjs knows the way to it.
//
// `stop(part, name, way, after)` goes the way, takes the picture and goes on, also when the way is blocked.
// `stop.list(part, name, way)` gives back the names the way found, or none and a picture of where it was blocked.
import { AiAppClient } from '../ai-app-client.mjs';
import { linkTo, madeUpYouTube } from '../made-up-youtube.mjs';
import { runInPage } from '../smoke-shell.mjs';

/** The first opening of a screen compiles it. */
const FIRST = { timeout: 45_000 };
const named = (name) => ({ name, exact: true });
const texts = (locator) => locator.evaluateAll((nodes) => nodes.map((node) => node.textContent.trim()).filter(Boolean));

/** A request that fails, or is still open when the window closes, fails on the page and doesn't end the tour. The list says what is missing. */
const orGiveUp = (answer) => (route) => answer(route).catch((problem) => {
	let over = true;
	try { over = route.request().frame().page().isClosed(); } catch { /* its page is on the way out */ }
	if (!over) console.log(`        did not arrive: ${route.request().url().split('#')[0]} (${String(problem.message).split('\n')[0]})`);
	return route.abort().catch(() => {});
});
/** Small enough to read on a phone. */
const RAIN = ['```flow', 'title: The rain barrel', 'length: 60 rounds', '', 'source Rain: 2 every 3 rounds', 'store Barrel: limit 12', 'goal Tomatoes', '', 'Rain -> Barrel', 'Barrel -> Watering can: 4 water', 'Watering can -> Tomatoes', '```'].join('\n');

/** A server nobody has an account on yet. */
export async function nobodyYet({ page, stop, address }) {
	await stop('Before signing in', 'First start of a new server', async () => {
		await page.goto(address);
		await page.locator('.first-steps').waitFor(FIRST);
	});
}

/** Somebody who is not signed in. */
export async function signedOut({ page, stop, address, app, world }) {
	const start = async () => { await page.goto(address); await page.locator('.login-auth-panel').waitFor(FIRST); };
	const press = (name) => page.getByRole('button', named(name)).first().click();
	const heading = (name) => page.getByRole('heading', named(name)).waitFor(FIRST);

	await stop('Before signing in', 'The front page, when the community has an address of its own', async () => {
		// The server writes that address into the page (WABI_COMMUNITY_PATH), and here the walk does.
		await page.route(`${address}/`, orGiveUp(async (route) => {
			const response = await route.fetch();
			await route.fulfill({ response, body: (await response.text()).replace('/*__WABI_PLACE__*/null', '"/crew"') });
		}));
		try { await page.goto(address); await heading('Where to?'); } finally { await page.unroute(`${address}/`); }
	});
	await stop('Before signing in', 'Sign in', start);
	await stop('Before signing in', 'Create an account', async () => {
		await start();
		await press('Create a registered account');
		await heading('Find your place here.');
	});
	await stop('Before signing in', 'Join with an invite', async () => {
		const { token } = await world.ask('/invites', 'mira', { expiresInHours: 24, uses: 8 });
		// An invitation from 127.0.0.1 is refused, because no guest gets there. So this page believes it is somewhere else.
		const elsewhere = 'https://wabi.example';
		await page.route(`${elsewhere}/**`, orGiveUp(async (route) => {
			const { pathname, search } = new URL(route.request().url());
			await route.fulfill({ response: await route.fetch({ url: (pathname.startsWith('/api/') ? app.server.origin : address) + pathname + search }) });
		}));
		await page.goto(`${elsewhere}/join#invite=${token}`);
		await heading('Night Crew');
		await page.getByLabel('Your name').waitFor();
	});
	await stop('Before signing in', 'Another server', async () => {
		await start();
		await press('Change server');
		await page.locator('.connection-box').waitFor();
	});
	await stop('Before signing in', 'The owner lost the password', async () => {
		await start();
		await page.getByText('I run this server and lost my password').click();
		await heading('Back in with a recovery code');
	});
	await stop('Before signing in', 'An address that is not there', async () => {
		await page.goto(`${address}/nothing-here`);
		await page.locator('.public-page').waitFor(FIRST);
	});
	await stop('Before signing in', 'Letting an AI in', async () => {
		await world.ask('/user/me', 'mira'); // she may have to sign in again first
		const { api, server } = app, { token } = world.people.mira;
		const { body: { url } } = await api('/ai-connections/server', { token, headers: { 'X-Stepup-Token': await api.stepup(token) }, body: { app: 'claude', origin: server.origin } });
		await page.goto(await new AiAppClient(url).start());
		await page.locator('#ai-name').waitFor(FIRST);
	});
}

/** Somebody who signs in for the first time. */
export async function newcomer({ page, stop }) {
	await stop('Arriving', 'Welcome', () => page.locator('.server-hub').waitFor(FIRST));
}

/** Theo, a normal member. */
export async function member(tools) {
	const { page, open, stop, phone, world } = tools;
	const button = (name, inside = page) => inside.getByRole('button', named(name)).filter({ visible: true }).first();
	const item = (name) => page.getByRole('menuitem', named(name)).first();
	const anyItem = page.getByRole('menuitem').first(), viewer = button('Close image viewer');
	const composer = page.locator('.composer'), box = page.locator('textarea.composer__input');

	await stop('Arriving', 'Server home', () => open.home());
	await stop('Arriving', 'Server home, People', async () => {
		await open.home();
		await page.locator('.hub-tabs').getByText('People', { exact: true }).click();
	});
	await stop('Arriving', 'Switch servers', async () => {
		await open.room('general');
		await page.evaluate(() => dispatchEvent(new Event('wabi:open-server-switcher')));
		await page.locator('.switcher-panel').waitFor(FIRST);
	}, () => page.locator('.switcher-close').click());

	if (phone) await stop('Chat', 'List of rooms', () => open.rooms());
	await stop('Chat', 'A room', () => open.room('general'));
	await stop('Chat', 'A room with pictures', () => open.room('art'));
	await stop('Chat', 'A room with a table', () => open.room('game-night'));
	await stop('Chat', 'News', () => open.room('news'));
	await stop('Chat', 'A post in the Reader', async () => {
		await open.room('news');
		await page.getByRole('button', { name: /^Read it all/ }).last().click();
		await page.locator('.reader-post').waitFor(FIRST);
	});
	await stop('Chat', 'A picture, opened', async () => {
		await open.room('art');
		await page.locator('img.inline-image').last().click();
		await viewer.waitFor(FIRST);
	});
	const message = page.locator('.message', { hasText: 'new keyboard' }).last();
	const messageMenu = async () => { await open.room('general'); await message.click({ button: 'right' }); await anyItem.waitFor(); };
	if (!phone) await stop('Chat', 'Buttons on a message', async () => {
		await open.room('general');
		await message.hover();
		await page.locator('.message-actions').filter({ visible: true }).first().waitFor();
		return 'keep';
	});
	await stop('Chat', 'Menu of a message', messageMenu);
	await stop('Chat', 'Answering', async () => { await messageMenu(); await item('Reply').click(); }, () => page.locator('.cancel-reply').click()); // Escape does not end an answer
	await stop('Chat', 'Passing a message on', async () => { await messageMenu(); await item('Forward').click(); await page.getByRole('dialog').first().waitFor(FIRST); });
	const ownMenu = async () => { await open.room('game-night'); await page.locator('.message', { hasText: 'there is always a lever' }).last().click({ button: 'right' }); await anyItem.waitFor(); };
	await stop('Chat', 'Changing a message', async () => { await ownMenu(); await item('Edit message').click(); await page.locator('.edit-textarea').waitFor(FIRST); }, () => page.locator('.edit-textarea').press('Escape'));
	await stop('Chat', 'Deleting a message', async () => { await ownMenu(); await item('Delete message').click(); await page.getByRole('alertdialog').or(page.getByRole('dialog')).first().waitFor(FIRST); });
	await stop('Chat', 'Reporting a message', async () => { await messageMenu(); await item('Report message').click(); await page.locator('#report-reason').waitFor(FIRST); });
	const emojis = async () => {
		await open.room('general');
		await button(phone ? 'Attach a file' : 'Add emoji', composer).click();
		if (phone) await item('Add emoji').click();
		await page.locator('.emoji-picker').waitFor(FIRST);
	};
	const noEmojis = () => page.locator('.emoji-picker .picker-head').getByRole('button', { name: 'Close' }).click(); // on a phone it lies over the way to the rooms
	await stop('Chat', 'Emojis and stickers', emojis, noEmojis);
	await stop('Chat', 'Emojis, searched', async () => {
		await emojis();
		await page.locator('.emoji-picker input[type=search]').fill('heart');
		await page.locator('.emoji-btn').first().waitFor();
	}, noEmojis);
	await stop('Chat', 'Attach', async () => { await open.room('general'); await button('Attach a file', composer).click(); await anyItem.waitFor(); });
	await stop('Chat', 'Making a flow map', async () => { await open.room('general'); await button('Attach a file', composer).click(); await item('Flow map').click(); await page.locator('.flow-maker').waitFor(FIRST); });
	await stop('Chat', 'Files, ready to send', async () => {
		await open.room('general');
		const files = ['spire', 'krathong'].map((name) => new URL(`../../src/styles/looks/art/${name}.webp`, import.meta.url).pathname);
		await composer.locator('input[type=file]:not([data-media-input])').setInputFiles(files);
		await page.locator('.staged-file__name').nth(1).waitFor();
	}, async () => { for (const gone = composer.getByRole('button', { name: /^Remove/ }); await gone.count();) await gone.first().click(); });
	for (const [name, text, list] of [['Commands', '/', '.command-palette'], ['Naming somebody', 'ask @', '.suggestions']]) await stop('Chat', name, async () => {
		await open.room('general');
		await box.click();
		await box.pressSequentially(text);
		await page.locator(list).waitFor(FIRST);
	}, () => box.fill(''));
	await stop('Chat', 'Search in a room', async () => {
		await open.room('general');
		await page.getByRole('button', { name: /^Search messages in/ }).filter({ visible: true }).first().click();
		await page.locator('.stage-search input').fill('keyboard');
	});
	await stop('Chat', 'Menu of a room', async () => {
		await open.room('general');
		await open.rooms();
		await page.locator('.channel-sidebar .channel-btn').filter({ hasText: 'game-night', visible: true }).first().click({ button: 'right' });
		await page.getByRole('menu').first().waitFor();
	});
	await stop('Chat', 'Menu of a folder', async () => {
		await open.rooms();
		await page.locator('.channel-sidebar .category-row').filter({ hasText: 'The game', visible: true }).first().click({ button: 'right' });
		await page.getByRole('menu').first().waitFor();
	});
	const roomActions = async () => { await open.room('general'); await button('More actions', page.locator('.stage-bar')).click(); await anyItem.waitFor(); };
	await stop('Chat', 'More actions in a room', roomActions);
	await stop('Chat', 'About a room', async () => { await roomActions(); await item('About this channel').click(); await page.locator('.stage-pop').waitFor(); }, () => page.keyboard.press('Escape'));
	await stop('Chat', 'Jump to', async () => {
		await open.rooms();
		await page.locator('.sb-search').filter({ visible: true }).click();
		await page.locator('.jump__input').fill('dr');
	});
	// In a room that is gone again afterwards, so no other picture changes.
	await stop('Chat', 'A flow map in a message', async () => {
		({ id: world.rooms['rain-barrel'] } = await world.ask('/channels', 'mira', { name: 'rain-barrel', channel_type: 'text' }));
		for (const who of ['jun', 'theo']) await world.ask(`/channels/${world.rooms['rain-barrel']}/join`, who, {});
		await world.say('jun', 'rain-barrel', RAIN);
		await open.room('rain-barrel');
		await page.locator('.chat-container .flow-place .flow').waitFor(FIRST);
	}, async () => { await open.room('general'); await world.ask(`/channels/${world.rooms['rain-barrel']}`, 'mira', undefined, 'DELETE'); delete world.rooms['rain-barrel']; });
	await stop('Chat', 'House rules', async () => {
		await open.room('general');
		await runInPage(page, () => import('/src/lib/communityRulesUi.ts').then(({ communityRulesOpen }) => communityRulesOpen.set(true)));
		await page.getByRole('dialog').first().waitFor(FIRST);
	});

	await stop('Chat', phone ? 'All work screens' : 'More work screens', async () => {
		await open.room('general');
		await page.locator(phone ? '.w-folio-trigger' : '.w-folio__more').filter({ visible: true }).first().click();
		await (phone ? page.locator('.w-folio-sheet__row') : page.getByRole('menu')).first().waitFor();
	});

	const people = async () => {
		await open.room('general');
		const panel = page.locator('[data-panel-id="users"]');
		if (phone) await page.locator('.stage-people').filter({ visible: true }).click();
		else if (await panel.getAttribute('aria-pressed') !== 'true') await panel.click();
		await page.locator('.prow-shell').first().waitFor();
	};
	const sofia = page.locator('.prow-shell').filter({ hasText: 'Sofia Reyes', visible: true }).first();
	await stop('People', 'Who is here', people);
	await stop('People', 'Menu of a person', async () => {
		await people();
		if (phone) await sofia.getByRole('button', { name: /^Actions for/ }).click();
		else await sofia.locator('.prow').click({ button: 'right' });
		await anyItem.waitFor();
	});
	await stop('People', 'Card of a person', async () => { await people(); await sofia.locator('.prow').click(); await page.locator('.popout-container').waitFor(FIRST); });
	await stop('People', 'Profile of a person', () => open.profile('sofia'));
	await stop('People', 'Your own profile', () => open.profile('theo'));
	await stop('People', 'Your own profile, changing it', async () => { await open.profile('theo'); await button('Edit page').click(); }, () => button('Cancel').click());
	await stop('People', 'You', async () => {
		await open.room('general');
		await page.locator(phone ? '.mnav-tab[data-nav="you"]' : '.sb-foot-avatar').click();
		await (phone ? page.locator('.you-page') : page.getByRole('menu').first()).waitFor(FIRST);
	});

	/** What a phone folds into the menu of a private chat. */
	const chatAction = async (name, folded = name) => {
		if (!phone) return button(name).click();
		await button('Conversation actions').click();
		await item(folded).click();
	};
	await stop('Private chats', 'All of them', () => open.chat());
	await stop('Private chats', 'With one person', () => open.chat('Nora Ellis'));
	await stop('Private chats', 'A new one, not encrypted yet', async () => {
		if (!world.chats['Iris Wong']) world.chats['Iris Wong'] = (await world.tell('theo', 'create-dm', { targetUserId: `user-${world.people.iris.id}` }, 'dm-created', 'dm-error')).channelId;
		await open.chat('Iris Wong');
	});
	await stop('Private chats', 'A group', () => open.chat('Secret level'));
	await stop('Private chats', 'Settings of a group', async () => { await open.chat('Secret level'); await chatAction('Group settings'); });
	await stop('Private chats', 'Friends', async () => {
		await open.chat();
		await page.locator('.dm-hub-tab').filter({ hasText: 'Friends' }).click();
		await page.locator('.friends-panel').waitFor(FIRST);
	});
	await stop('Private chats', 'A new group', async () => {
		await open.chat();
		await button('More ways to start a conversation').click();
		await item('New group').click();
		await page.getByRole('dialog', named('New group')).waitFor(FIRST);
	});

	// Mira, Jun and Amara sit in there without a microphone. Theo's is a made-up one that beeps.
	const leave = page.getByRole('button', { name: /^Leave/ }).filter({ visible: true }).first(), call = page.locator('.incoming-call-modal');
	const loud = page.locator(`[data-channel-id="${world.rooms['Loud Room']}"] .channel-btn`).filter({ visible: true });
	await stop('Talking', 'In a voice room, reading on', async () => {
		await open.room('general');
		await open.rooms();
		await loud.click();
		await leave.waitFor(FIRST);
	});
	await stop('Talking', 'A voice room', () => open.room('Loud Room'), () => leave.click());
	await stop('Talking', 'Calling somebody', async () => { await open.chat('Nora Ellis'); await chatAction('Call Nora Ellis'); await call.waitFor(FIRST); }, () => call.getByRole('button', named('Cancel')).click());
	await stop('Talking', 'Somebody calls', async () => {
		await open.room('general');
		world.online.nora.socket.emit('call-initiate', { targetUserId: `user-${world.people.theo.id}`, isVideoCall: false, requestId: crypto.randomUUID(), routes: ['p2p', 'wabidb'] });
		await call.waitFor(FIRST);
	}, () => call.getByRole('button', named('Decline')).click());

	const threads = async () => { await open.room('bug-hunt'); if (await button('Threads').count()) await button('Threads').click(); };
	await stop('Other rooms', 'Forum', threads);
	await stop('Other rooms', 'Forum, a thread', async () => { await threads(); await page.locator('.forum-post-row-open').first().click(); await page.locator('.forum-article-title').waitFor(FIRST); });
	await stop('Other rooms', 'Forum, a new thread', async () => { await threads(); await page.locator('.forum-new').click(); await page.locator('.forum-composer-textarea').waitFor(FIRST); });
	await stop('Other rooms', 'Forum, topics', async () => { await threads(); await page.locator('.forum-browse-open').filter({ visible: true }).first().click(); await page.locator('.forum-tile').first().waitFor(); });
	const wikiPage = async () => {
		await open.room('handbook');
		if (await page.locator('.wiki-start').count()) await page.locator('.wiki-contents-page').first().click();
		await page.locator('.wiki-prose').waitFor(FIRST);
	};
	await stop('Other rooms', 'Wiki', () => open.room('handbook'));
	await stop('Other rooms', 'Wiki, a page', wikiPage);
	await stop('Other rooms', 'Wiki, writing a page', async () => { await wikiPage(); await button('Edit page').click(); await page.getByRole('textbox', named('Page text')).waitFor(FIRST); }, () => button('Cancel').click());
	await stop('Other rooms', 'Gallery', () => open.room('sketches'));
	await stop('Other rooms', 'Gallery, a picture', async () => { await open.room('sketches'); await page.locator('.gallery-card').first().click(); await viewer.waitFor(FIRST); });

	const cover = async (spoiler) => {
		const { albums } = await world.ask(`/albums?scopeType=channel&scopeId=${world.rooms.sketches}`, 'mira');
		const { items } = await world.ask(`/albums/${albums[0].id}/items`, 'mira');
		for (const item of items.slice(1, 3)) await world.ask(`/albums/${albums[0].id}/items/${item.id}/spoiler`, 'mira', { spoiler }, 'PUT');
	};
	await stop('Other rooms', 'Gallery, covered pictures', async () => { await cover(true); await open.room('sketches'); await page.locator('.gallery-card .cover').nth(1).waitFor(FIRST); await page.locator('.gallery-card .cover').last().scrollIntoViewIfNeeded(); }, () => cover(false));

	await stop('Project', 'Board', () => open.project('Board'));
	await stop('Project', 'Board, as a table', async () => { await open.project('Board'); await button('Table').click(); await page.locator('.planner-table').waitFor(FIRST); }, () => button('Cards').click());
	await stop('Project', 'Board, as a timeline', async () => { await open.project('Board'); await button('Timeline').click(); }, () => button('Cards').click());
	await stop('Project', 'A card', async () => { await open.project('Board'); await page.locator('.board-lanes').getByText('Raft tips over').first().click(); await page.locator('#card-title').waitFor(FIRST); });
	const projectPages = await stop.list('Project', 'All pages', async () => {
		await open.project('Board');
		const strip = page.locator('.project-tabs'), names = await texts(strip.locator('button:not(.view-group)'));
		for (const menu of await strip.locator('.view-group').all()) {
			await menu.click();
			await page.getByRole('menuitemradio').first().waitFor();
			names.push(...await page.getByRole('menuitemradio').evaluateAll((all) => all.map((one) => (one.getAttribute('aria-label') ?? one.innerText).trim())));
			await page.keyboard.press('Escape');
		}
		return [...new Set(names)];
	});
	for (const name of projectPages) if (name !== 'Board') await stop('Project', name, () => open.project(name));
	await stop('Project', 'Search', async () => { await open.project('Board'); await page.locator('.search-project').click(); await page.getByRole('searchbox').filter({ visible: true }).fill('raft'); });

	await workScreens(tools);
	if (!phone) await besideTheStage(tools);
	await settings(tools);
}

/** The work screens, empty and at work. */
async function workScreens({ page, open, stop, phone }) {
	for (const name of ['Activity', 'Calls', 'Map', 'Files', 'Reader', 'My Planner']) await stop('Work screens', name, () => open.workspace(name));
	for (const view of ['board', 'journal', 'projects']) await stop('Work screens', `My Planner, ${view}`, async () => {
		await open.workspace('Activity');
		await page.evaluate((view) => sessionStorage.setItem('plannerDeepLinkView', view), view); // read when the planner opens
		await open.workspace('My Planner');
		await page.locator(`.planner-view.view-${view}`).waitFor(FIRST);
	});
	await stop('Work screens', 'Notes', async () => { await open.workspace('Notes'); if (!phone) await page.locator('.note-row').first().click(); });
	// These two show what belongs to the room one comes from.
	await stop('Work screens', 'Whiteboard', async () => { await open.project('Board'); await open.workspace('Whiteboard'); });
	await stop('Work screens', 'Watch', async () => { await open.room('game-night'); await open.workspace('Watch'); });
	await stop('Work screens', 'Watch, with a video', async () => {
		await madeUpYouTube(page.context());
		await page.getByPlaceholder('Paste a YouTube link').fill(linkTo('nightwalk01'));
		await page.getByRole('button', named('Start')).click();
		await page.locator('.watch-video iframe').waitFor(FIRST);
	});
	await stop('Work screens', 'Media', async () => { await open.room('sketches'); await open.workspace('Media'); });
	await stop('Work screens', '3D viewer', async () => {
		await open.workspace('3D viewer');
		for (const name of ['Model link / example', 'Try sample']) await page.getByRole('button', named(name)).click();
		await page.locator('.models canvas').first().waitFor(FIRST);
	});

	const type = (text) => page.keyboard.type(text), key = (name) => page.keyboard.press(name);
	const office = {
		Documents: ['New document', async () => {
			await page.getByLabel('Document title on the page').fill('How the storm works');
			await page.getByLabel('Document content').click();
			await type('It comes from the west and it is never in a hurry. First the birds leave, then the light goes, then somebody says it will be fine.');
			await key('Enter');
			await type('What to do: tie down the anvil. Then tie down Leo.');
		}],
		Sheets: ['New spreadsheet', async () => {
			await page.locator('.sheet-grid').click({ position: { x: 90, y: 45 } });
			for (const [who, chips] of [['Who', 'Chips owed'], ['Leo', '7'], ['Theo', '3'], ['Amara', '0'], ['Gary', '12']]) { await type(who); await key('Tab'); await type(chips); await key('Enter'); }
		}],
		Present: ['New presentation', () => page.getByLabel('Slide title').first().fill('Driftwood in five minutes')]
	};
	for (const [name, [fresh, write]] of Object.entries(office)) {
		await stop('Work screens', name, () => open.workspace(name));
		await stop('Work screens', `${name}, at work`, async () => {
			await open.workspace(name);
			const goOn = page.locator('.workspace-gate__action');
			if (await goOn.isVisible()) await goOn.click();
			await page.getByRole('button', named(fresh)).first().click(FIRST);
			await write();
		});
	}
}

/** The panels one can open beside a room. A phone has no place for them. */
async function besideTheStage({ page, open, stop }) {
	const panels = await stop.list('Beside the stage', 'All panels', async () => {
		await open.room('general');
		return page.locator('[data-panel-id]').evaluateAll((nodes) => nodes.map((node) => [node.dataset.panelId, node.getAttribute('aria-label') ?? node.textContent.trim()]));
	});
	for (const [id, name] of panels) if (id !== 'users') await stop('Beside the stage', name, async () => {
		await open.room('general');
		for (const other of await page.locator('[data-panel-id][aria-pressed="true"]').all()) await other.click();
		await page.locator(`[data-panel-id="${id}"]`).click();
	});
	await stop('Beside the stage', 'More panels', async () => { await open.room('general'); await page.locator('.stub-add').click(); await page.locator('.panel-drawer').first().waitFor(); });
}

/** Every page of Settings, and every part of a long one. */
async function settings({ page, open, stop, phone }) {
	const frame = page.locator('.wabi-settings-modal');
	if (phone) await stop('Settings', 'All pages', async () => { await open.settings('Appearance'); await frame.locator('.settings-back').click(); });
	const pages = await stop.list('Settings', 'The list of pages', async () => { await open.settings('Appearance'); return texts(frame.locator('[id^="settings-tab-"] > span:first-of-type')); });
	for (const name of pages) {
		const parts = await stop.list('Settings', `The parts of ${name}`, async () => { await open.settings(name); return texts(frame.locator('[id^="settings-parttab-"]')); });
		if (!parts.length) await stop('Settings', name, () => open.settings(name));
		for (const part of parts) await stop('Settings', `${name}, ${part}`, () => open.settings(name, part));
	}
}

/** Mira, who runs the server. */
export async function owner({ page, open, stop, phone, world }) {
	await stop('Arriving', 'Set-up of a new server', async () => {
		await runInPage(page, () => import('/src/lib/adminNavigationState.ts').then(({ openOwnerSetup }) => openOwnerSetup('first')));
		await page.locator('.owner-setup').waitFor(FIRST);
	});
	await stop('People', 'Menu of a person, for the owner', async () => {
		await open.room('general');
		const panel = page.locator('[data-panel-id="users"]'), sofia = page.locator('.prow-shell').filter({ hasText: 'Sofia Reyes', visible: true }).first();
		if (phone) await page.locator('.stage-people').filter({ visible: true }).click();
		else if (await panel.getAttribute('aria-pressed') !== 'true') await panel.click();
		await sofia.waitFor();
		if (phone) await sofia.getByRole('button', { name: /^Actions for/ }).click();
		else await sofia.locator('.prow').click({ button: 'right' });
		await page.getByRole('menuitem').first().waitFor();
	});
	await stop('Settings', 'Admin', () => open.settings('Admin'));
	const pages = await stop.list('Server Center', 'The list of pages', async () => { await open.admin('Overview'); return texts(page.locator('.admin-nav-item')); });
	for (const name of pages) await stop('Server Center', name, () => open.admin(name));

	const plus = async () => { await open.rooms(); await page.locator('.sb-sec-add').click(); await page.getByRole('menuitem').first().waitFor(); };
	await stop('Making rooms', 'What can be made', plus);
	await stop('Making rooms', 'A new room', async () => { await plus(); await page.getByRole('menuitem', { name: 'New channel' }).click(); await page.locator('.create-channel-dialog').waitFor(FIRST); });
	await stop('Making rooms', 'A new room in a folder', async () => { await open.rooms(); await page.locator('.category-row').filter({ hasText: 'The game', visible: true }).locator('.category-add').click(); await page.locator('.create-channel-dialog').waitFor(FIRST); });
	const room = page.locator('.channel-settings'), openRoom = async () => {
		await open.room('general');
		await page.evaluate((channelId) => dispatchEvent(new CustomEvent('wabi:channel-settings', { detail: { channelId } })), world.rooms.general);
		await room.waitFor(FIRST);
	};
	const tabs = await stop.list('Making rooms', 'Settings of a room, the list of pages', async () => { await openRoom(); return texts(room.getByRole('tab')); });
	for (const name of tabs) await stop('Making rooms', `Settings of a room, ${name}`, async () => { await openRoom(); await room.getByRole('tab', named(name)).click(); });
}

/** Somebody who only looks in, without an account. */
export async function guest({ page, open, stop, phone }) {
	// Whoever is new gets the rules first. They come when the server has answered, so nobody can press past them before.
	await stop('Arriving', 'As a guest', async () => {
		const read = page.getByRole('button', { name: /read these rules/ });
		await read.click(FIRST);
		await read.waitFor({ state: 'hidden' });
		await open.room('general');
	});
	await stop('Arriving', 'As a guest, You', async () => {
		await open.room('general');
		await page.locator(phone ? '.mnav-tab[data-nav="you"]' : '.sb-foot-avatar').click();
		await (phone ? page.locator('.you-page') : page.getByRole('menu').first()).waitFor(FIRST);
	});
}
