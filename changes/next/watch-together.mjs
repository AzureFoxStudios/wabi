/** Theo and four others watch something in the game night. YouTube is never asked: a made-up one answers. */
import { linkTo, madeUpYouTube } from '../../frontend/scripts/made-up-youtube.mjs';

export const look = { width: 1500, height: 860 };

export default async ({ page, open, world }) => {
	await madeUpYouTube(page.context());
	await open.room('game-night');
	await open.workspace('Watch');
	const watch = page.locator('[data-watch-view]');
	await watch.getByPlaceholder('Paste a YouTube link').fill(linkTo('nightwalk01'));
	await watch.getByRole('button', { name: 'Start' }).click();
	await watch.locator('iframe').waitFor();
	const channelId = world.rooms['game-night'];
	for (const who of ['nora', 'iris', 'sofia', 'mira']) world.online[who].socket.emit('watch-join', { channelId });
	await watch.locator('.watch-face').nth(4).waitFor();
	world.online.iris.socket.emit('watch-add', { channelId, videoId: 'mountains02', title: 'Three days over the pass' });
	await watch.getByText('Three days over the pass').waitFor();
	world.online.nora.socket.emit('watch-add', { channelId, videoId: 'short000004', title: 'Twelve seconds of rain' });
	await watch.getByText('Twelve seconds of rain').waitFor();
	return watch.locator('.watch-page');
};
