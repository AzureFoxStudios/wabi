/**
 * The example bots that Server Center shows, with the address of this server and the key filled in.
 * They are the files in `examples/bots`, word for word: `botExamples.test.ts` compares them, and
 * says how to copy a changed one into this file.
 */
export type BotLanguage = 'js' | 'py';

const PROGRAMS: Record<BotLanguage, { file: string; run: string; text: string }> = {
	js: {
		file: 'dice.mjs',
		run: 'node dice.mjs',
		text: `// A bot for Wabi that rolls dice. Save it as dice.mjs and start it: node dice.mjs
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
const DICE = /\\b(\\d*)d(\\d+)\\b/i;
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
`
	},
	py: {
		file: 'dice.py',
		run: 'python3 dice.py',
		text: `# A bot for Wabi that rolls dice. Save it as dice.py and start it: python3 dice.py
# Then write "@dice 2d6" or "/roll 2d6" in a channel the bot is in. It needs Python 3.6 or newer.
import json, random, re, sys, time
if sys.version_info < (3, 6):
    sys.exit("This bot needs Python 3.6 or newer. This is Python " + sys.version.split()[0] + ".")
import urllib.error, urllib.request

SERVER = "{{SERVER}}"
KEY = "{{KEY}}"

def say(text):
    sys.stderr.write(text + "\\n")

class Refused(Exception):
    status = 0

# One call to the server.
def ask(method, path, body=None):
    headers = {"Authorization": "Bot " + KEY, "Content-Type": "application/json", "User-Agent": "dice"}
    data = None if body is None else json.dumps(body).encode()
    try:
        with urllib.request.urlopen(urllib.request.Request(SERVER + path, data, headers, method=method), timeout=40) as answer:
            return json.loads(answer.read().decode())
    except urllib.error.HTTPError as error:
        if error.code == 401:
            sys.exit("The key isn't right (401). Make a new one in Server Center \\u203a AI and bots.")
        try:
            refused = Refused(json.loads(error.read().decode())["error"])
        except (ValueError, KeyError, TypeError):
            refused = Refused("The server answered " + str(error.code))
        refused.status = error.code
        raise refused

# The same until it works: again after 1, 2, 4 ... 30 seconds.
def ask_until_it_works(method, path, body=None):
    wait = 0
    while True:
        try:
            data = ask(method, path, body)
            if wait:
                say("Back again.")
            return data
        except (Refused, OSError, ValueError) as error:
            status = getattr(error, "status", 0)
            if status == 409:
                sys.exit("Another program is listening with this key.")
            if status == 400:
                sys.exit(str(error))
            if not wait:
                say("Trying again: " + (str(error) if status else "the line is lost (" + str(getattr(error, "reason", error)) + ")"))
            wait = min(30, wait * 2 or 1)
            time.sleep(wait)

# "2d6" is two dice with six sides. Without that it is one.
DICE = re.compile(r"\\b(\\d*)d(\\d+)\\b", re.I)
def roll(text):
    found = DICE.search(text)
    many, sides = (int(found.group(1) or 1), int(found.group(2))) if found else (1, 6)
    dice = [random.randint(1, max(1, min(sides, 1000))) for _ in range(max(1, min(many, 20)))]
    return "\\U0001f3b2 " + " + ".join(map(str, dice)) + (" = " + str(sum(dice)) if len(dice) > 1 else "")

def main():
    ask_until_it_works("PUT", "/api/bot/commands", {"commands": [{"name": "roll", "description": "roll some dice, like 2d6"}]})
    name = ask_until_it_works("GET", "/api/bot/rooms")["bot"]["username"]
    say(name + " is listening. Write @" + name + " 2d6 in the channel.")
    after = ""
    while True:
        inbox = ask_until_it_works("GET", "/api/bot/inbox?wait=25&after=" + after)
        after = inbox["cursor"]
        for event in inbox["events"]:
            if event["kind"] == "reply" and not DICE.search(event["text"]):
                continue  # Somebody says thanks.
            try:
                ask("POST", "/api/bot/send-message", {"channel_id": event["channelId"], "replyTo": event["messageId"], "content": roll(event["text"])})
            except (Refused, OSError, ValueError) as error:
                say(repr(event["text"]) + " got no answer: " + str(error))  # The others still get theirs.

try:
    main()
except KeyboardInterrupt:
    pass
`
	}
};

export const exampleFile = (language: BotLanguage): string => PROGRAMS[language].file;
export const exampleRun = (language: BotLanguage): string => PROGRAMS[language].run;

/** Both stand between quotes in the programs, so nothing may end those. */
export function filledExample(language: BotLanguage, server: string, key: string): string {
	const safe = (text: string) => text.replace(/["'\\\r\n]/g, '');
	return PROGRAMS[language].text.replace('{{SERVER}}', () => safe(server).replace(/\/+$/, '')).replace('{{KEY}}', () => safe(key));
}
