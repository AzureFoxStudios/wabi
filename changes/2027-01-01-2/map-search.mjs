export default async ({ page, open }) => {
	await open.workspace('Map');
	await page.evaluate(async () => (await import('/src/lib/mapSpot.ts')).askedSpot.set({ latitude: 13.74842, longitude: 100.49527, zoom: 16.5, name: 'Saranrom Park' }));
	await page.locator('.street-card').getByText('Park ·').waitFor({ timeout: 60_000 });
	await page.locator('.street-card').getByRole('button', { name: 'Close' }).click();
	await page.getByRole('combobox', { name: 'Search this map' }).fill('coffee');
	await page.getByRole('option', { name: /Café/ }).first().waitFor();
	return page.locator('.vector-stage');
};
