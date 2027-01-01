#!/usr/bin/env python3
"""Brings a Lore project on a Wabi server to an exact commit of a Git repository.

    lore_from_git.py --server http://127.0.0.1:8088 --project 42 --git ~/repo.git \\
        --commit origin/main --token-file ~/.config/wabi/lore.token --state ~/.config/wabi/lore-42.json

It sends only what changed, as one change per commit on the first line of the branch (with
--one: a single change). What each run left is in the state file. When somebody changed
something in the project since then, it stops and names the files. It goes one way: nothing
in Git is touched.

The first time there is no state. --begin takes the project as it is now for the start; the
files that aren't in Git then go, so look at --dry-run first. --keep FILE names paths, one in
a line, that stay although Git doesn't have them; the state file remembers them.

It only goes forward, to a commit that has the last one in it. --back goes anywhere.

What a Lore project can't hold is left out and named: links, the ignore lists, and the mark
that a file is a program.

Exit: 0 it is the same now, 3 somebody changed the project, 4 the server refused, 1 anything else.
"""
import argparse, fcntl, hashlib, http.client, io, json, os, subprocess, sys, time, urllib.error, urllib.parse, urllib.request, zipfile

RESERVED = {".git", ".lore", ".mirror-cache", ".wabi-repo.json", ".wabi-mirror-fetched-at", ".wabiignore", ".loreignore"}
AT_ONCE = 30


class Stop(Exception):
    def __init__(self, code, words):
        super().__init__(words)
        self.code = code


def git(repo, *args, data=None):
    done = subprocess.run(["git", "-C", repo, *args], input=data, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if done.returncode:
        raise Stop(1, f"git {args[0]}: {done.stderr.decode(errors='replace').strip()}")
    return done.stdout


def tree(repo, commit):
    """What the commit holds: {path: blob}, and what of it Lore can't: {path: why}."""
    files, left_out = {}, {}
    for line in git(repo, "ls-tree", "-r", "-z", commit).decode().split("\0"):
        if not line:
            continue
        meta, path = line.split("\t", 1)
        mode, _, blob = meta.split()
        if mode == "120000":
            left_out[path] = "a link"
        elif mode == "160000":
            left_out[path] = "another repository"
        elif any(part.lower() in RESERVED for part in path.split("/")):
            left_out[path] = "a name Lore keeps for itself"
        else:
            files[path] = blob
            if mode == "100755":
                left_out[path] = "only its mark as a program"
    return files, left_out


def contents(repo, blobs):
    """The bytes of each blob, one after the other."""
    asked = subprocess.Popen(["git", "-C", repo, "cat-file", "--batch"], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
    try:
        for blob in blobs:
            asked.stdin.write(blob.encode() + b"\n")
            asked.stdin.flush()
            head = asked.stdout.readline().split()
            if len(head) != 3:
                raise Stop(1, f"git doesn't have {blob}")
            data = asked.stdout.read(int(head[2]))
            asked.stdout.read(1)
            yield blob, data
    finally:
        asked.stdin.close()
        asked.wait()


class Server:
    def __init__(self, address, project, token):
        self.base = f"{address.rstrip('/')}/api/addons/lore/repos/{project}"
        self.token = token

    def ask(self, path, data=None, tries=24):
        request = urllib.request.Request(self.base + path, data=data, headers={"Authorization": f"Bearer {self.token}", "Content-Type": "application/zip"})
        try:
            with urllib.request.urlopen(request, timeout=1200) as answer:
                return answer.read()
        except urllib.error.HTTPError as error:
            if error.code == 429 and tries:
                time.sleep(5)
                return self.ask(path, data, tries - 1)
            words = error.read(4000).decode(errors="replace")
            raise Stop(3 if error.code == 409 else 4, f"the server answered {error.code}: {words}") from None

    def files(self):
        """What the project holds, {path: SHA-256}, and the server's own marks for it."""
        try:
            told = json.loads(self.ask("/manifest"))
            if told.get("readOnly"):
                raise Stop(4, "this project is a read-only copy of another repository")
            marks = {file["path"]: file.get("etag") or "" for file in told["files"] if file.get("status") != "deleted"}
            # A large file's mark is no hash of all its bytes, so those are fetched.
            hashes = {path: mark if len(mark) == 64 else hashlib.sha256(self.ask("/files/" + urllib.parse.quote(path))).hexdigest() for path, mark in marks.items()}
        except (OSError, ValueError, http.client.HTTPException) as error:
            raise Stop(1, f"no answer from the server: {error}") from None
        return hashes, marks


def packed(message, sent, removed, expected, branch=None):
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED, compresslevel=6) as archive:
        archive.writestr("change.json", json.dumps({"message": message, "branch": branch, "remove": removed, "expect": expected}, ensure_ascii=False))
        for path, data in sent:
            archive.writestr("files/" + path, data)
    return out.getvalue()


def differences(now, then):
    return sorted(path for path in now.keys() | then.keys() if now.get(path) != then.get(path))


def named(paths, most=30):
    return "\n".join(f"  {path}" for path in paths[:most]) + (f"\n  and {len(paths) - most} more" if len(paths) > most else "")


def steps(repo, start, target, one):
    if one or not start:
        return [target]
    line = git(repo, "rev-list", "--first-parent", target).decode().split()
    if start not in line:
        return [target]
    ahead = line[: line.index(start)][::-1]
    return ahead if len(ahead) <= AT_ONCE else [target]


def holds(repo, commit, earlier):
    return not subprocess.run(["git", "-C", repo, "merge-base", "--is-ancestor", earlier, commit], stderr=subprocess.DEVNULL).returncode


def save(path, state):
    with open(path + ".new", "w") as out:
        json.dump(state, out)
        out.flush()
        os.fsync(out.fileno())
    os.replace(path + ".new", path)


def run(args):
    repo = args.git
    target = git(repo, "rev-parse", "--verify", args.commit + "^{commit}").decode().strip()
    with open(args.token_file) as file:
        server = Server(args.server, args.project, file.read().strip())
    keep = set()
    if args.keep:
        with open(args.keep) as file:
            keep = {line.rstrip("\n") for line in file if line.strip()}
    state = None
    if os.path.exists(args.state):
        with open(args.state) as file:
            state = json.load(file)
    forgotten = []
    if args.also_remove and state is None:
        with open(args.also_remove) as file:
            forgotten = [line.rstrip("\n") for line in file if line.strip()]
    live, marks = server.files()
    if state is None:
        if not args.begin and not args.dry_run:
            raise Stop(1, "there is no state yet; look at --dry-run, then start with --begin")
        state = {"commit": "", "files": live, "blobs": {}, "keep": sorted(keep)}
    else:
        if state.get("sending", {}).get("files") == live:
            # The run before this one ended before it heard that its change went in.
            state = state["sending"]
        moved = differences(live, state["files"])
        if moved:
            raise Stop(3, f"somebody changed {len(moved)} files in the project since {state['commit'][:9]}; nothing was sent:\n{named(moved)}")
    keep |= set(state["keep"])
    if state["commit"] and not args.back and not holds(repo, target, state["commit"]):
        raise Stop(1, f"{target[:9]} doesn't have {state['commit'][:9]} in it, where the project stands: it's older, or it's other work. Nothing was sent. --back goes there all the same")

    hashes = {}
    for commit in steps(repo, state["commit"], target, args.one):
        files, left_out = tree(repo, commit)
        unsure = [path for path, blob in files.items() if path not in live or state["blobs"].get(path) != blob]
        for blob, data in contents(repo, sorted({files[path] for path in unsure} - hashes.keys())):
            hashes[blob] = hashlib.sha256(data).hexdigest()
        sent = sorted(path for path in unsure if live.get(path) != hashes[files[path]])
        removed = sorted(path for path in live if path not in files and path not in keep)
        if forgotten:
            removed = sorted({*removed, *(path for path in forgotten if path not in files and path not in live)})
            forgotten = []
        subject = git(repo, "log", "-1", "--format=%cs %s", commit).decode(errors="replace").strip()
        print(f"{commit[:9]} {subject}: {len(sent)} new or changed, {len(removed)} removed")
        after = {**{path: known for path, known in live.items() if path not in removed}, **{path: hashes[files[path]] for path in sent}}
        if args.dry_run:
            if args.names and (sent or removed):
                print(named(["+ " + path for path in sent] + ["- " + path for path in removed], 10_000))
            live, state["blobs"] = after, files
            continue
        if sent or removed:
            by_blob = {}
            for path in sent:
                by_blob.setdefault(files[path], []).append(path)
            body = packed(
                f"Wabi main {commit[:9]} of {subject}"[:400],
                ((path, data) for blob, data in contents(repo, list(by_blob)) for path in by_blob[blob]),
                removed,
                {path: marks.get(path, "") for path in sent + removed},
            )
            print(f"  sending {len(body) / 1e6:.1f} MB", flush=True)
            save(args.state, {**state, "sending": {"commit": commit, "files": after, "blobs": files, "keep": sorted(keep)}})
            try:
                print(f"  revision {json.loads(server.ask('/change-sets', body))['revision']}")
            except (OSError, ValueError, http.client.HTTPException) as error:
                # The answer was lost. What is there now says whether it went in.
                print(f"  no answer ({error}); looking at the project")
        live, marks = server.files()
        wrong = differences(live, after)
        if wrong:
            raise Stop(1, f"NOT THE SAME after {commit[:9]}, {len(wrong)} files:\n{named(wrong)}")
        state = {"commit": commit, "files": live, "blobs": files, "keep": sorted(keep)}
        save(args.state, state)
    if not args.dry_run:
        files, left_out = tree(repo, target)
        print(f"the same as {target[:9]}: {len(files)} files" + (f", and {len(keep & live.keys())} kept that Git doesn't have" if keep else ""))
    reasons = {}
    for path, why in left_out.items():
        reasons.setdefault(why, []).append(path)
    for why, paths in sorted(reasons.items()):
        print(f"  left out, {why}: {len(paths)}")


def main():
    options = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    for name in ("server", "project", "git", "commit", "token-file", "state"):
        options.add_argument("--" + name, required=True)
    options.add_argument("--keep")
    options.add_argument("--also-remove", metavar="FILE", help="with --begin: paths Lore still remembers although the project has no such file")
    for name in ("begin", "one", "back", "dry-run", "names"):
        options.add_argument("--" + name, action="store_true")
    args = options.parse_args()
    args.git, args.state, args.token_file = (os.path.expanduser(path) for path in (args.git, args.state, args.token_file))
    try:
        with open(args.state + ".lock", "w") as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise Stop(1, "another run is still going") from None
            run(args)
    except Stop as stop:
        print(f"stopped: {stop}", file=sys.stderr)
        return stop.code
    return 0


if __name__ == "__main__":
    sys.exit(main())
