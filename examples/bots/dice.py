# A bot for Wabi that rolls dice. Save it as dice.py and start it: python3 dice.py
# Then write "@dice 2d6" or "/roll 2d6" in a channel the bot is in. It needs Python 3.6 or newer.
import json, random, re, sys, time
if sys.version_info < (3, 6):
    sys.exit("This bot needs Python 3.6 or newer. This is Python " + sys.version.split()[0] + ".")
import urllib.error, urllib.request

SERVER = "{{SERVER}}"
KEY = "{{KEY}}"

def say(text):
    sys.stderr.write(text + "\n")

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
            sys.exit("The key isn't right (401). Make a new one in Server Center \u203a AI and bots.")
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
DICE = re.compile(r"\b(\d*)d(\d+)\b", re.I)
def roll(text):
    found = DICE.search(text)
    many, sides = (int(found.group(1) or 1), int(found.group(2))) if found else (1, 6)
    dice = [random.randint(1, max(1, min(sides, 1000))) for _ in range(max(1, min(many, 20)))]
    return "\U0001f3b2 " + " + ".join(map(str, dice)) + (" = " + str(sum(dice)) if len(dice) > 1 else "")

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
                say('"' + event["text"] + '" got no answer: ' + str(error))  # The others still get theirs.

try:
    main()
except KeyboardInterrupt:
    pass
