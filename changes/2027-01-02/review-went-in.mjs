export default async ({ page, open, world }) => {
	const reviews = `/projects/${world.rooms.Driftwood}/reviews`;
	const tower = (await world.ask(reviews, 'sofia', undefined, 'GET')).reviews.find(({ title }) => title === 'The tower, third try');
	await world.ask(`${reviews}/${tower.reviewId}/withdraw`, 'sofia', { expectedRevision: tower.revision, wentInWith: 'commit 7be41d0' });
	await open.project('Reviews');
	await page.getByRole('button', { name: /^Closed 1/ }).click();
	const row = page.locator('.review').filter({ hasText: 'The tower, third try' });
	await row.getByText('Went in with commit 7be41d0').waitFor();
	return row;
};
