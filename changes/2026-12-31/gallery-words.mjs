export const look = { as: 'sofia' };
export default async ({ page, open }) => {
	await open.room('sketches');
	await page.getByRole('button', { name: 'Actions for the-tower.webp', exact: true }).last().click();
	await page.getByRole('menuitem', { name: 'Edit title and caption', exact: true }).click();
	const form = page.getByRole('dialog', { name: 'Edit title and caption' });
	await form.getByLabel('Title', { exact: true }).fill('The tower at night');
	return form;
};
