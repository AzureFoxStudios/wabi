export const look = { as: 'mira' };
export default async ({ page, open }) => {
	await open.workspace('Present');
	await page.getByRole('button', { name: 'New presentation', exact: true }).click();
	await page.getByLabel('Slide title', { exact: true }).fill('Garden day');
	await page.getByRole('button', { name: 'Ways to present', exact: true }).click();
	await page.getByRole('menuitem', { name: /^Present to a channel/ }).click();
	return page.getByRole('dialog');
};
