export const look = { as: 'sofia' };
export default async ({ page, open }) => {
	await open.room('sketches');
	await page.getByRole('button', { name: 'Actions for the-tower.webp', exact: true }).last().click();
	const menu = page.getByRole('menu');
	await menu.getByRole('menuitem', { name: 'Download', exact: true }).waitFor();
	return menu;
};
