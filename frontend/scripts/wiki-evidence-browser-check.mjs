// Part of wiki-workspace-browser-smoke.mjs: search, sources, history, moving a page and page links.
// Leaves pictures of each view in the scratch folder.
import assert from 'node:assert/strict';

export async function checkWikiEvidence({ page, backend, account, scratch, origin }) {
	const api = async (path, data, who = account, method = 'POST') => {
		const response = await fetch(backend + '/api/' + path, {
			method, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + who.accessToken },
			body: JSON.stringify(data)
		});
		assert.ok(response.ok, path + ' ' + response.status);
		return response.json();
	};
	const room = await api('channels', { name: 'design-library', channel_type: 'wiki' });
	async function join(username) {
		const member = await api('auth/register', { username, password: 'Local-fixture-' + username + '-193!' });
		await api('channels/' + room.id + '/join', {}, member);
		return member;
	}
	const kai = await join('Kai');
	const maya = await join('Maya');
	const path = 'wiki/' + room.id + '/pages';
	const create = (title, body, parent, orderIndex = 0) =>
		api(path, { title, body, parentPageId: parent?.pageId, orderIndex });
	const guide = await create('Inclusive design', 'Start with [[Writing alt text]] and [[Keyboard navigation]].');
	const intro = 'A useful image description gives readers the information they would miss if the image disappeared.';
	const action = 'For an image that acts as a button, describe the action. A magnifying glass in a search bar might simply read **Search**. See [Functional images](https://www.w3.org/WAI/tutorials/images/functional/).';
	const example = 'On a trail map, “Footbridge closed north of the lake” tells a walker where to change course. “Map of a lake” leaves that out.';
	const decision = 'Use the [alt text decision tree](https://www.w3.org/WAI/tutorials/images/decision-tree/) to decide what belongs in the description.';
	const decoration = 'A background flourish can use an empty alt attribute. The [decorative images guide](https://www.w3.org/WAI/tutorials/images/decorative/) explains when to leave it empty.';
	const text = (exampleText, last = decoration) => [intro, '## Start with the purpose', decision, exampleText,
		'## Describe the action', action, '## When to leave it empty', last].join('\n\n');
	let article = await create('Writing alt text', intro, guide, 1);
	async function revise(who, body) {
		article = await api(path + '/' + article.pageId, {
			title: article.title, expectedUpdatedAtMicros: article.updatedAtMicros, body, parentPageId: guide.pageId, orderIndex: 1
		}, who, 'PUT');
	}
	await revise(kai, text('Include the important details.', 'Skip decorations.'));
	await new Promise(resolve => setTimeout(resolve, 1100));
	await revise(account, text('Include the important details.'));
	await new Promise(resolve => setTimeout(resolve, 1100));
	await revise(maya, text(example));
	await create('Keyboard navigation', 'Test the tab order before publishing.', guide, 2);
	await create('Color and contrast', 'Check text against its background.', guide, 3);
	await create('Forms and labels', 'Always pair each control with a label.', guide, 4);
	const writing = await create('Content style', 'Review examples in [[Writing alt text]].', null, 2);
	await create('Image captions', 'Use the caption for context. Keep the alt text focused on what the image adds.', writing);
	await create('Voice and tone', 'Speak plainly and use active verbs.', writing);
	const publishing = await create('Publishing', 'Editorial notes and checklists.', null, 3);
	await create('Review checklist', 'Check the alt text on each diagram and photo before publishing.', publishing);
	await create('Release notes', 'Write a summary for members.', publishing);
	await create('Resources', 'Guides and reference material.', null, 4);

	await page.setViewportSize({ width: 1900, height: 980 });
	await page.reload({ waitUntil: 'networkidle' });
	await page.getByText(room.name, { exact: true }).first().click();
	const wiki = page.locator('.wiki-channel').first();
	const search = wiki.getByRole('searchbox');
	const capture = async name => {
		await page.evaluate(() => document.fonts.ready);
		await wiki.screenshot({ path: scratch + '/wiki-' + name + '.png', animations: 'disabled' });
	};
	await search.fill('alt text');
	await wiki.locator('.wiki-results button').nth(2).waitFor();
	assert.equal(await wiki.locator('.wiki-result-title').first().textContent(), article.title);
	await search.press('Enter');
	await wiki.locator('.wiki-article-title').filter({ hasText: article.title }).waitFor();
	await wiki.locator('.wiki-meta').filter({ hasText: 'Maya' }).waitFor();
	await wiki.locator('.wiki-ref').nth(2).waitFor();
	assert.equal(await wiki.locator('.wiki-sources li').count(), 3);
	await wiki.locator('.wiki-result-title').first().click();
	await capture('search');
	await search.focus();
	await search.press('Escape');
	await wiki.locator('.wiki-tree-list').waitFor();
	await wiki.locator('.wiki-article-title').click();
	await capture('reading');
	await wiki.locator('.wiki-ref').first().click();
	assert.ok(await wiki.locator('.wiki-sources li').first().evaluate(el => document.activeElement === el));
	assert.equal(await wiki.locator('.wiki-sources a').first().getAttribute('href'), 'https://www.w3.org/WAI/tutorials/images/decision-tree/');
	await capture('sources');
	await wiki.locator('.wiki-return button').first().click();
	assert.ok(await wiki.locator('.wiki-prose a').first().evaluate(el => document.activeElement === el));
	const history = wiki.getByRole('button', { name: /^History/ });
	await history.click();
	await wiki.locator('.wiki-drawer-item').first().click();
	await wiki.locator('.wiki-changes ins').filter({ hasText: 'Footbridge closed' }).waitFor();
	assert.match(await wiki.locator('.wiki-changes del').innerText(), /important details/);
	assert.match(await wiki.locator('.wiki-history-names').innerText(), /Kai/);
	await capture('history');
	await wiki.locator('.wiki-current-version').click();
	await wiki.locator('.wiki-drawer-close').click();
	await page.setViewportSize({ width: 390, height: 844 });
	await wiki.locator('.wiki-pages-toggle').waitFor();
	await wiki.locator('.wiki-ref').first().click();
	assert.ok(await wiki.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
	await capture('phone');
	await history.click();
	await wiki.locator('.wiki-drawer-item').first().click();
	await wiki.locator('.wiki-changes ins').waitFor();
	assert.ok(await wiki.locator('.wiki-body').evaluate(el => el.scrollWidth <= el.clientWidth + 1));
	await wiki.locator('.wiki-drawer-close').click();
	await page.setViewportSize({ width: 1440, height: 900 });
	await wiki.getByRole('button', {name: 'Page actions'}).click();
	await page.getByRole('menuitem', {name: 'New subpage'}).click();
	assert.equal(await wiki.getByRole('button', {name: 'Parent page: ' + article.title, exact: true}).count(), 1);
	await wiki.getByRole('button', {name: 'Insert', exact: true}).click();
	await page.getByRole('menuitem', {name: 'Add source'}).click();
	await wiki.getByLabel('Source URL').fill('javascript:alert(1)');
	const submit = wiki.getByRole('button', {name: 'Add source', exact: true});
	assert.ok(await submit.isDisabled());
	await wiki.getByLabel('Source URL').fill('https://www.w3.org/WAI/');
	await wiki.getByLabel('Link text (optional)').fill('WAI');
	await submit.click();
	await wiki.getByRole('textbox', { name: 'Page title' }).fill('Further reading');
	await wiki.getByRole('button', {name: 'Create page', exact: true}).click();
	await wiki.locator('.wiki-sources a').filter({hasText:'WAI'}).waitFor();
	await page.goto(origin + '/?wabiNav=wiki_page&channelId=' + room.id + '&pageId=' + article.pageId, { waitUntil: 'networkidle' });
	await wiki.locator('.wiki-article-title').filter({ hasText: article.title }).waitFor();
	// A page of its own stands under Subpages at the end of the page.
	await wiki.locator('.wiki-end-row').filter({ hasText: 'Further reading' }).waitFor();
	await wiki.getByRole('button', {name: 'Edit page'}).click();
	await wiki.getByRole('button', {name: 'Parent page: ' + guide.title, exact: true}).click();
	const parents = page.getByRole('menu', {name: 'Parent page'});
	assert.equal(await parents.getByRole('menuitemradio', {name: 'Further reading'}).count(), 0, 'a page is not offered a page of its own');
	await parents.getByRole('menuitemradio', {name: writing.title}).click();
	await wiki.getByRole('button', {name: 'Save', exact: true}).click();
	await wiki.locator('.wiki-crumb').filter({hasText: 'Content style'}).waitFor();
	await wiki.locator('.wiki-end-row').filter({hasText: 'Further reading'}).waitFor();
}
