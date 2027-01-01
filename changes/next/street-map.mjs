export default async ({ page, open }) => {
	await open.workspace('Map');
	await page.evaluate(async () => (await import('/src/lib/mapSpot.ts')).askedSpot.set({ latitude: 13.74654, longitude: 100.49328, zoom: 16.5, name: 'Wat Pho' }));
	await page.locator('.street-card').getByText('Temple').waitFor({ timeout: 60_000 });
	return page.locator('.vector-stage');
};
