# Save as dice.py, run: python3 dice.py
# Then write @dice 2d6 in a channel the bot is in, or /roll 2d6
import json, random, sys, time, urllib.error, urllib.request

if sys.version_info < (3, 8):
    sys.stderr.write("This bot needs Python 3.8 or newer.\n")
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
        sys.stderr.write("The key isn't right (401). Make a new one in Server Center › AI and bots.\n")
        sys.exit(1)
    if getattr(error, "code", None) == 409:
        sys.stderr.write("Another program is listening with this key.\n")
        sys.exit(1)

wait, lost = 1, False
while True:
    try:
        api("/api/bot/commands", {"commands": [{"name": "roll", "description": "roll some dice"}]}, "PUT")
        break
    except Exception as error:
        stop(error)
        if not lost:
            sys.stderr.write("The line is lost. Trying again.\n")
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
                sys.stderr.write((getattr(error, "reason", None) or str(error)) + "\n")
    except Exception as error:
        stop(error)
        if not lost:
            sys.stderr.write("The line is lost. Trying again.\n")
        lost = True
        time.sleep(wait)
        wait = min(30, wait * 2)
