// Discord's side is a stand-in; the servers are made up.
import { discordInBrowser, discordStandIn, GENERAL, JAM, PEOPLE } from '../../frontend/scripts/discord-stand-in.mjs';

export default async ({ page }) => {
	const discord = await discordStandIn();
	await discordInBrowser(page.context(), discord, 'mira');
	const at = (id, hash, folder) => (hash ? `https://cdn.discordapp.com/${folder}/${id}/${hash}.webp?size=128` : null);
	const { person, servers } = PEOPLE.mira;
	const status = {
		configured: true, redirectUri: null, linked: true, linkedAt: '2027-01-01T00:00:00Z',
		account: { id: person.id, username: person.username, globalName: person.global_name, avatarUrl: at(person.id, person.avatar, 'avatars') },
		guilds: servers.map((one) => ({ id: one.id, name: one.name, owner: one.owner, permissions: one.permissions, members: one.approximate_member_count, iconUrl: at(one.id, one.icon, 'icons'), bannerUrl: at(one.id, one.banner, 'banners') })),
		places: [{ guildId: JAM, channelId: GENERAL, name: 'show-your-build' }, { guildId: JAM, channelId: '1147291038472619014', name: 'looking-for-team' }]
	};
	await page.route('**/api/discord/status', (route) => route.fulfill({ headers: { 'Access-Control-Allow-Origin': route.request().headers().origin ?? '*', 'Access-Control-Allow-Credentials': 'true', 'Access-Control-Allow-Headers': 'authorization, content-type' }, json: status }));
	await page.reload();
	await page.locator('.server-rail').getByRole('button', { name: 'Discord', exact: true }).click();
	await page.locator('.discord-sidebar').getByRole('button', { name: /AI Game Jam/ }).click();
	await page.locator('.discord-stage').getByText('ana, bo').waitFor();
	await discord.stop();
	return [page.locator('.discord-sidebar .row').first(), page.locator('.discord-stage .page')];
};
