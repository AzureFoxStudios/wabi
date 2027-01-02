import { apiOf } from '../../frontend/scripts/signed-in-page.mjs';

/** Mira has made a bot. Nora throws, Theo types a / and finds the bot's command on top of Wabi's own. */
export default async ({ page, open, world }) => {
	const { mira } = world.people, room = world.rooms['game-night'], api = apiOf(mira.origin);
	const as = async (who, path, body, method) => {
		const answer = await api(path, { body, method, ...who });
		if (answer.status >= 300) throw new Error(`${path}: ${answer.status} ${JSON.stringify(answer.body)}`);
		return answer.body;
	};
	const owner = { token: mira.token, headers: { 'X-Stepup-Token': await api.stepup(mira.token) } };
	const face = await page.evaluate(() => {
		const canvas = Object.assign(document.createElement('canvas'), { width: 256, height: 256 }), brush = canvas.getContext('2d');
		const dot = (x, y) => { brush.beginPath(); brush.arc(x, y, 19, 0, 7); brush.fill(); };
		brush.fillStyle = '#b3392f'; brush.fillRect(0, 0, 256, 256);
		brush.fillStyle = '#fff6e5'; brush.beginPath(); brush.roundRect(48, 48, 160, 160, 30); brush.fill();
		brush.fillStyle = '#b3392f'; for (const [x, y] of [[88, 88], [168, 88], [128, 128], [88, 168], [168, 168]]) dot(x, y);
		return canvas.toDataURL('image/png').split(',')[1];
	});
	const form = new FormData();
	form.set('profilePicture', new Blob([Buffer.from(face, 'base64')], { type: 'image/png' }), 'dice.png');
	const { profilePictureUrl: picture } = await (await fetch(`${mira.origin}/api/upload-profile-picture`, { method: 'POST', headers: { Authorization: `Bearer ${mira.token}` }, body: form })).json();

	const { botUserId, botToken } = await as(owner, '/bot/create', { username: 'dice' });
	await as(owner, '/bot/picture', { botUserId, picture });
	await as(owner, '/bot/channel-access', { botUserId, channelId: room, allow: true });
	const dice = { headers: { Authorization: `Bot ${botToken}` } };
	await as(dice, '/bot/commands', { commands: [{ name: 'roll', description: 'roll some dice, like 2d6' }] }, 'PUT');
	// As its program does: from then on it is a bot, and no AI of the server.
	await as(dice, '/bot/inbox?wait=0', undefined, 'GET');

	await open.room('game-night');
	for (const [who, text, thrown] of [['nora', '/roll 2d6', '🎲 5 + 3 = 8'], ['jun', '/roll 2d6 for the last seat', '🎲 6 + 5 = 11']]) {
		const replyTo = await world.say(who, 'game-night', text);
		await as(dice, '/bot/send-message', { channel_id: room, replyTo, content: thrown });
		await page.getByText(thrown, { exact: true }).waitFor();
	}
	const box = page.locator('.composer__input');
	await box.fill('/ro');
	const menu = page.locator('.suggestions');
	await menu.getByText('roll some dice, like 2d6').waitFor();
	return [page.locator('[data-message-id]').filter({ hasText: '/roll 2d6' }).first(), box];
};
