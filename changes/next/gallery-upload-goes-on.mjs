const art = (name) => new URL(`../../frontend/src/styles/looks/art/${name}.webp`, import.meta.url).pathname;
export const look = { as: 'sofia' };
export default async ({ page, open }) => {
	await open.room('sketches');
	// The third one stays on its way.
	let begun = 0;
	await page.route('**/upload/resumable/init', (route) => ((begun += 1) < 3 ? route.continue() : undefined));
	await page.locator('.gallery-channel input[type=file]').setInputFiles(['space', 'pixel', 'diamonds', 'riso', 'sakura', 'storm'].map(art));
	const line = page.locator('.gallery-sending');
	await line.getByText('2 of 6', { exact: false }).waitFor();
	return [page.locator('.gallery-tools'), line, page.locator('.gallery-recent')];
};
