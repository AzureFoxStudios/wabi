// A bot for Wabi that rolls dice. Save it as dice.mjs and start it: node dice.mjs
// Then write "@dice 2d6" or "/roll 2d6" in a channel the bot is in. It needs Node 18 or newer.
const SERVER = '{{SERVER}}';
const KEY = '{{KEY}}';

function stop(why) {
	console.error(why);
	process.exit(1);
}
if (typeof fetch !== 'function') stop('This bot needs Node 18 or newer. This is Node ' + process.versions.node + '.');

// One call to the server.
async function ask(method, path, body) {
	const answer = await fetch(SERVER + path, {
		method,
		headers: { Authorization: 'Bot ' + KEY, 'Content-Type': 'application/json' },
		body: body && JSON.stringify(body),
		signal: AbortSignal.timeout(40000)
	});
	if (answer.status === 401) stop("The key isn't right (401). Make a new one in Server Center › AI and bots.");
	const data = await answer.json().catch(() => ({ error: 'The server answered ' + answer.status }));
	if (data.error) throw Object.assign(new Error(data.error), { status: answer.status });
	return data;
}

// The same until it works: again after 1, 2, 4 … 30 seconds.
async function askUntilItWorks(method, path, body) {
	for (let wait = 0; ; ) {
		try {
			const data = await ask(method, path, body);
			if (wait) console.log('Back again.');
			return data;
		} catch (error) {
			if (error.status === 409) stop('Another program is listening with this key.');
			if (error.status === 400) stop(error.message);
			if (!wait) console.error('Trying again: ' + (error.status ? error.message : 'the line is lost (' + ((error.cause && error.cause.code) || error.message) + ')'));
			wait = Math.min(30, wait * 2 || 1);
			await new Promise((done) => setTimeout(done, wait * 1000));
		}
	}
}

// "2d6" is two dice with six sides. Without that it is one.
const DICE = /\b(\d*)d(\d+)\b/i;
function roll(text) {
	const [, many, sides] = DICE.exec(text) || [0, 1, 6];
	const dice = [];
	while (dice.length < Math.min(Number(many) || 1, 20)) dice.push(1 + Math.floor(Math.random() * Math.min(sides, 1000)));
	return '🎲 ' + dice.join(' + ') + (dice.length > 1 ? ' = ' + dice.reduce((sum, die) => sum + die) : '');
}

async function main() {
	await askUntilItWorks('PUT', '/api/bot/commands', { commands: [{ name: 'roll', description: 'roll some dice, like 2d6' }] });
	const name = (await askUntilItWorks('GET', '/api/bot/rooms')).bot.username;
	console.log(name + ' is listening. Write @' + name + ' 2d6 in the channel.');
	let after = '';
	for (;;) {
		const inbox = await askUntilItWorks('GET', '/api/bot/inbox?wait=25&after=' + after);
		after = inbox.cursor;
		for (const event of inbox.events) {
			if (event.kind === 'reply' && !DICE.test(event.text)) continue; // Somebody says thanks.
			try {
				await ask('POST', '/api/bot/send-message', { channel_id: event.channelId, replyTo: event.messageId, content: roll(event.text) });
			} catch (error) {
				console.error(JSON.stringify(event.text) + ' got no answer: ' + error.message); // The others still get theirs.
			}
		}
	}
}
main();
