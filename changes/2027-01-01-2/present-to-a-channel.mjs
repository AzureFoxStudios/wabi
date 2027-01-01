export const look = { as: 'mira' };
export default async ({ page, open }) => {
	await open.workspace('Present');
	const turnOn = page.getByRole('button', { name: 'Turn on Present', exact: true });
	if (await turnOn.isVisible()) await turnOn.click();
	await page.getByRole('button', { name: 'New presentation', exact: true }).first().click();
	await page.getByLabel('Slide title', { exact: true }).fill('Garden day');
	await page.getByRole('button', { name: 'Ways to present', exact: true }).click();
	await page.getByRole('menuitem', { name: /^Present to a channel/ }).click();
	return page.getByRole('dialog');
};
