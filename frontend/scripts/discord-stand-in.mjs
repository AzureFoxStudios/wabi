// A small Discord for checks: the calls Wabi's server makes (sign-in code, person, servers, giving the key back) on
// 127.0.0.1, and in the browser its sign-in page, its pictures and the public widget. Made-up people, no real account.
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';

const HASH = '8f3c4b6b2c1d4e5f60718293a4b5c6d7';
const COLOURS = ['#7c5cff', '#0f9d8a', '#d9622b', '#c2417c', '#3a7bd5', '#8a8f2b'];
const server = (id, name, more = {}) => ({ id, name, icon: HASH, banner: null, owner: false, permissions: '104324673', features: [], approximate_member_count: 40, approximate_presence_count: 9, ...more });

export const JAM = '1047291038472619000', RAFT = '1047291038472619001', QUIET = '1047291038472619002';
export const LOUNGE = '1147291038472619010', GENERAL = '1147291038472619011';
export const PEOPLE = {
	mira: {
		person: { id: '1047291038472619999', username: 'mira.sails', global_name: 'Mira', avatar: HASH },
		servers: [
			server(JAM, 'AI Game Jam', { banner: HASH, approximate_member_count: 3268 }),
			server(RAFT, 'The Raft', { owner: true, approximate_member_count: 14 }),
			server(QUIET, 'Quiet Corner', { icon: null, permissions: '32' }),
			...['Blender Harbour', 'Board Games on Friday', 'Climbing Hall', 'Garden Plot 12', 'Late Synths', 'Pixel Bakery', 'Retro Repair', 'Tiny Kitchens', 'Weather Watchers'].map((name, at) => server(`10472910384726191${10 + at}`, name, { icon: at % 3 ? HASH : null }))
		]
	},
	robin: {
		person: { id: '1047291038472619888', username: 'robin', global_name: null, avatar: null },
		servers: [server(JAM, 'AI Game Jam', { banner: HASH, approximate_member_count: 3268 }), server('1047291038472619777', "Robin's own", { owner: true, icon: null, approximate_member_count: 3 })]
	}
};
const WIDGETS = {
	[JAM]: {
		id: JAM, name: 'AI Game Jam', instant_invite: null, presence_count: 412,
		channels: [{ id: '1147291038472619012', name: 'Quiet room', position: 3 }, { id: LOUNGE, name: 'Lounge', position: 1 }, { id: '1147291038472619013', name: 'Show and tell', position: 2 }],
		members: [['ana', LOUNGE], ['bo', LOUNGE], ['kai', LOUNGE], ['lee', '1147291038472619013'], ['somebody']].map(([username, channel_id], id) => ({ id: String(id), username, status: 'online', avatar_url: `https://cdn.discordapp.com/widget-avatars/${username}`, ...(channel_id ? { channel_id } : {}) }))
	}
};

export async function discordStandIn() {
	const codes = new Map(), keys = new Map();
	const state = { client: 'fixture-client', secret: 'fixture-secret', asked: [], open: keys, down: false, address: '' };
	const answer = createServer(async (request, response) => {
		let body = '';
		for await (const part of request) body += part;
		const { pathname, searchParams } = new URL(request.url, 'http://discord');
		const form = new URLSearchParams(body);
		const say = (status, value) => { response.writeHead(status, { 'Content-Type': 'application/json' }); response.end(JSON.stringify(value)); };
		state.asked.push(`${request.method} ${pathname}`);
		if (state.down) return say(503, { message: 'down' });
		if (pathname === '/oauth2/token') {
			const code = codes.get(form.get('code'));
			codes.delete(form.get('code'));
			const fits = code && form.get('client_id') === state.client && form.get('client_secret') === state.secret && form.get('redirect_uri') === code.back
				&& createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url') === code.challenge;
			if (!fits) return say(400, { error: 'invalid_grant' });
			const key = randomBytes(12).toString('hex');
			keys.set(key, code.who);
			return say(200, { access_token: key, token_type: 'Bearer', expires_in: 604800, refresh_token: 'x', scope: 'identify guilds' });
		}
		if (pathname === '/oauth2/token/revoke') { keys.delete(form.get('token')); return say(200, {}); }
		const who = PEOPLE[keys.get(request.headers.authorization?.replace('Bearer ', ''))];
		if (!who) return say(401, { message: '401: Unauthorized' });
		if (pathname === '/users/@me') return say(200, who.person);
		if (pathname === '/users/@me/guilds') return say(200, searchParams.get('with_counts') === 'true' ? who.servers : []);
		say(404, {});
	});
	await new Promise((resolve) => answer.listen(0, '127.0.0.1', resolve));
	state.address = `http://127.0.0.1:${answer.address().port}`;
	state.stop = () => new Promise((resolve) => { answer.closeAllConnections(); answer.close(resolve); });
	/** Says yes: where Discord sends the browser. */
	state.yes = (authorize, who) => {
		const asked = new URL(authorize).searchParams;
		const code = randomBytes(10).toString('hex');
		codes.set(code, { who, challenge: asked.get('code_challenge'), back: asked.get('redirect_uri') });
		return `${asked.get('redirect_uri')}?${new URLSearchParams({ code, state: asked.get('state'), iss: 'https://discord.com' })}`;
	};
	return state;
}

const picture = (seed) => {
	const colour = COLOURS[createHash('md5').update(seed).digest()[0] % COLOURS.length];
	return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120" preserveAspectRatio="xMidYMid slice"><rect width="120" height="120" fill="${colour}"/><circle cx="82" cy="38" r="26" fill="#fff" opacity=".35"/><path d="M0 92 34 58l26 24 22-18 38 34v22H0z" fill="#000" opacity=".25"/></svg>`;
};

/** Discord as this browser sees it; nothing leaves for the internet. `who` is signed in there. Returns what was opened. */
export async function discordInBrowser(context, discord, who) {
	const opened = [];
	await context.route(/^https:\/\/(?:cdn\.discordapp\.com|media\.discordapp\.net)\//, (route) => route.fulfill({ contentType: 'image/svg+xml', body: picture(route.request().url()) }));
	await context.route('https://discord.com/**', async (route) => {
		const url = new URL(route.request().url());
		opened.push(url.href);
		const widget = /^\/api\/guilds\/(\d+)\/widget\.json$/.exec(url.pathname);
		if (widget) return route.fulfill({ status: WIDGETS[widget[1]] ? 200 : 403, headers: { 'Access-Control-Allow-Origin': '*' }, contentType: 'application/json', body: JSON.stringify(WIDGETS[widget[1]] ?? { message: 'Widget Disabled', code: 50004 }) });
		if (url.pathname !== '/oauth2/authorize') return route.fulfill({ contentType: 'text/html', body: `<title>Discord stand-in</title><h1>${url.pathname}</h1>` });
		const asked = url.searchParams;
		const no = `${asked.get('redirect_uri')}?${new URLSearchParams({ error: 'access_denied', error_description: 'The resource owner or authorization server denied the request', state: asked.get('state'), iss: 'https://discord.com' })}`;
		route.fulfill({ contentType: 'text/html', body: `<title>Sign-in stand-in</title><h1>Allow Wabi?</h1><p>${asked.get('scope')}</p><a id="yes" href="${discord.yes(url.href, who).replaceAll('&', '&amp;')}">Yes</a> <a id="no" href="${no.replaceAll('&', '&amp;')}">No</a>` });
	});
	return opened;
}
