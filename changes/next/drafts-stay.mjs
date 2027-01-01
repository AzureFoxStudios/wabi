export default async ({ page, open }) => {
	// Without the overview above the lanes, so that the cards are near the line.
	await page.evaluate(() => localStorage.setItem('wabi:projectOverview', '0'));
	await open.project('Decisions');
	await page.getByRole('button', { name: 'New decision', exact: true }).click();
	const form = page.locator('.decision-form');
	await form.locator('textarea, input').first().fill('Which colour for the front door?');
	await form.getByLabel('The answer').fill('Dark green, like the shutters');
	await open.project('Board');
	return [page.locator('.unfinished').first(), page.locator('[data-lane="in_progress"] .kanban-card-item').nth(1)];
};
