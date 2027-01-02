// Save as dice.mjs, run: node dice.mjs
// Then write @dice 2d6 in a channel the bot is in, or /roll 2d6
if (typeof fetch !== 'function') {
	console.error('This bot needs Node 18 or newer.');
	process.exit(1);
}
const SERVER = '{{SERVER}}';
const KEY = '{{KEY}}';
const headers = { Authorization: 'Bot ' + KEY, 'Content-Type': 'application/json' };

async function api(path, init = {}) {
	const response = await fetch(SERVER + path, { ...init, headers: { ...headers, ...init.headers } });
	const body = await response.json().catch(() => ({}));
	if (!response.ok) {
		const error = new Error(body.error || String(response.status));
		error.status = response.status;
		throw error;
	}
	return body;
}

function roll(text) {
	const match = /(\d*)d(\d+)/i.exec(text) || [0, 1, 6];
	const n = Math.min(20, Math.max(1, Number(match[1] || 1)));
	const sides = Math.min(100, Math.max(2, Number(match[2] || 6)));
	const faces = Array.from({ length: n }, () => 1 + Math.floor(Math.random() * sides));
	return faces.join(' + ') + (n > 1 ? ' = ' + faces.reduce((a, b) => a + b, 0) : '');
}

function stop(error) {
	if (error.status === 401) {
		console.error("The key isn't right (401). Make a new one in Server Center › AI and bots.");
		process.exit(1);
	}
	if (error.status === 409) {
		console.error('Another program is listening with this key.');
		process.exit(1);
	}
}

let wait = 1000;
let lost = false;
async function ready() {
	for (;;) {
		try {
			await api('/api/bot/commands', { method: 'PUT', body: JSON.stringify({ commands: [{ name: 'roll', description: 'roll some dice' }] }) });
			return;
		} catch (error) {
			stop(error);
			if (!lost) console.error('The line is lost. Trying again.');
			lost = true;
			await new Promise((done) => setTimeout(done, wait));
			wait = Math.min(30000, wait * 2);
		}
	}
}

await ready();
if (lost) console.log('Back again.');
console.log('dice is listening. Write @dice 2d6 in the channel.');
wait = 1000;
lost = false;
let after = '';
for (;;) {
	try {
		const inbox = await api('/api/bot/inbox?wait=25' + (after ? '&after=' + after : ''));
		if (lost) console.log('Back again.');
		lost = false;
		wait = 1000;
		after = inbox.cursor || after;
		for (const event of inbox.events || []) {
			try {
				const words = event.kind === 'command' ? event.rest : event.text;
				if (event.kind === 'command' || /\d*d\d+/i.test(words) || event.kind === 'mention') {
					await api('/api/bot/send-message', { method: 'POST', body: JSON.stringify({ channel_id: event.channelId, content: roll(words || '1d6'), replyTo: event.messageId }) });
				}
			} catch (error) {
				stop(error);
				console.error(error.message || 'One answer did not go out.');
			}
		}
	} catch (error) {
		stop(error);
		if (!lost) console.error('The line is lost. Trying again.');
		lost = true;
		await new Promise((done) => setTimeout(done, wait));
		wait = Math.min(30000, wait * 2);
	}
}
