/** The example programs, with this server and this key filled in. Same files as examples/bots. */
const diceMjs = `// Save as dice.mjs, run: node dice.mjs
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
	const match = /(\\d*)d(\\d+)/i.exec(text) || [0, 1, 6];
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
				if (event.kind === 'command' || /\\d*d\\d+/i.test(words) || event.kind === 'mention') {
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
`;

const dicePy = `# Save as dice.py, run: python3 dice.py
# Then write @dice 2d6 in a channel the bot is in, or /roll 2d6
import json, random, sys, time, urllib.error, urllib.request

if sys.version_info < (3, 8):
    sys.stderr.write("This bot needs Python 3.8 or newer.\\n")
    sys.exit(1)

SERVER = "{{SERVER}}"
KEY = "{{KEY}}"

def api(path, data=None, method=None):
    body = None if data is None else json.dumps(data).encode()
    req = urllib.request.Request(SERVER + path, data=body, method=method or ("POST" if body else "GET"))
    req.add_header("Authorization", "Bot " + KEY)
    req.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(req, timeout=40) as answer:
            return json.loads(answer.read().decode() or "{}")
    except urllib.error.HTTPError as error:
        raise error

def roll(text):
    n, sides = 1, 6
    for part in text.replace("+", " ").split():
        if "d" in part.lower():
            left, right = part.lower().split("d", 1)
            n = min(20, max(1, int(left or 1)))
            sides = min(100, max(2, int(right or 6)))
            break
    faces = [random.randint(1, sides) for _ in range(n)]
    return " + ".join(map(str, faces)) + (" = " + str(sum(faces)) if n > 1 else "")

def stop(error):
    if getattr(error, "code", None) == 401:
        sys.stderr.write("The key isn't right (401). Make a new one in Server Center › AI and bots.\\n")
        sys.exit(1)
    if getattr(error, "code", None) == 409:
        sys.stderr.write("Another program is listening with this key.\\n")
        sys.exit(1)

wait, lost = 1, False
while True:
    try:
        api("/api/bot/commands", {"commands": [{"name": "roll", "description": "roll some dice"}]}, "PUT")
        break
    except Exception as error:
        stop(error)
        if not lost:
            sys.stderr.write("The line is lost. Trying again.\\n")
        lost = True
        time.sleep(wait)
        wait = min(30, wait * 2)
if lost:
    print("Back again.")
print("dice is listening. Write @dice 2d6 in the channel.")
wait, lost, after = 1, False, ""
while True:
    try:
        inbox = api("/api/bot/inbox?wait=25" + (("&after=" + after) if after else ""))
        if lost:
            print("Back again.")
        lost, wait = False, 1
        after = inbox.get("cursor") or after
        for event in inbox.get("events") or []:
            try:
                words = event.get("rest") if event.get("kind") == "command" else event.get("text") or ""
                if event.get("kind") in ("command", "mention", "reply"):
                    api("/api/bot/send-message", {"channel_id": event["channelId"], "content": roll(words or "1d6"), "replyTo": event["messageId"]})
            except Exception as error:
                stop(error)
                sys.stderr.write((getattr(error, "reason", None) or str(error)) + "\\n")
    except Exception as error:
        stop(error)
        if not lost:
            sys.stderr.write("The line is lost. Trying again.\\n")
        lost = True
        time.sleep(wait)
        wait = min(30, wait * 2)
`;

export type BotLanguage = 'js' | 'py';

export function filledExample(language: BotLanguage, server: string, key: string): string {
	const source = language === 'py' ? dicePy : diceMjs;
	return source.replaceAll('{{SERVER}}', server.replace(/\/$/, '')).replaceAll('{{KEY}}', key);
}

export const exampleFile = (language: BotLanguage) => (language === 'py' ? 'dice.py' : 'dice.mjs');
export const exampleRun = (language: BotLanguage) => (language === 'py' ? 'python3 dice.py' : 'node dice.mjs');
