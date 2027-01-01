export default async ({ page, open }) => {
	await open.workspace('My Planner');
	await page.getByRole('tab', { name: 'Journal', exact: true }).or(page.getByRole('button', { name: /^View:/ })).first().click();
	if (await page.getByRole('menuitemradio', { name: 'Journal' }).count()) await page.getByRole('menuitemradio', { name: 'Journal' }).click();
	await page.getByRole('button', { name: 'New entry', exact: true }).click();
	await page.locator('.jr-text').fill('The lanterns are done.');
	await page.locator('.jr-crumb__back').click();
	await page.getByRole('button', { name: 'Go on writing', exact: true }).waitFor();
	return page.locator('.journal');
};
export const look = { margin: 30 };
