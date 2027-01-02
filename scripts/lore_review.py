#!/usr/bin/env python3
"""Work goes through a Lore project on a Wabi server and comes back to Git as a commit.

    lore_review.py send --name my-idea --commit my-branch        a commit goes onto the review branch uploads/my-idea
    lore_review.py take --onto origin/main --ref refs/heads/from-lore REVISION...

Both need --server, --project, --git, --token-file and --state, the same as lore_from_git.py,
which keeps the project's own branch at a commit of Git. What was sent is noted beside that state file.

`send` puts everything between where the commit left main and the commit into one change with the
commit's words. It touches only its review branch, and each round gets a branch of its own. It refuses when the project's own branch holds
other versions of these files than the commit was made from: bring the commit up to main first.

`take` makes one Git commit per change: the bytes come from Lore; author, time and words are those of
the commit that was sent. Links and program marks, which Lore can't hold, stay as Git has them. It is
put onto --onto by Git's own merge, and each following change onto the one before. Nothing is
pushed. A change that doesn't fit is named, and then no ref is written.

Exit: 0 done, 3 it doesn't fit (somebody changed the same), 4 the server refused, 1 anything else.
"""
import argparse, hashlib, http.client, json, os, subprocess, sys, urllib.parse
from lore_from_git import Server, Stop, contents, git, named, packed, save, tree


def entry(repo, commit, path):
    """(mode, blob) of a path, or None."""
    line = git(repo, "ls-tree", "-z", commit, "--", ":(literal)" + path).decode()
    return tuple(line.split("\t", 1)[0].split()[::2]) if line else None


def touched(repo, old, new):
    """{path: (old mode, new mode, old blob, new blob)}; a rename is one that goes and one that comes."""
    out = git(repo, "diff-tree", "-r", "-z", "--no-renames", old, new).decode().split("\0")
    return {path: tuple(meta.lstrip(":").split()[:4]) for meta, path in zip(out[::2], out[1::2])}


def notes_of(args):
    return args.state + ".sent"


def send(args, server):
    repo, commit = args.git, git(args.git, "rev-parse", "--verify", args.commit + "^{commit}").decode().strip()
    branch = "uploads/" + args.name
    for note in (note for note in os.listdir(notes_of(args)) if len(note) == 64) if os.path.isdir(notes_of(args)) else ():
        with open(os.path.join(notes_of(args), note)) as file:
            held_by = json.load(file)
        if held_by["branch"] == branch:
            if held_by["commit"] == commit:
                # The same call again. Not after an answer that got lost: then there is no note, and the stop below says what to do.
                print(f"revision {note}\n  on {branch} since the call before")
                return
            raise Stop(1, f"{branch} holds {note[:9]} already; send each round under a name of its own, such as {args.name}-2")
    base = git(repo, "merge-base", commit, args.main).decode().strip()
    changes = touched(repo, base, commit)
    if not changes:
        raise Stop(1, "it changes nothing")
    if len(changes) > 500:
        raise Stop(1, f"{len(changes)} files are too many for one review (500), so this work goes through Git")
    held, left_out = tree(repo, commit)
    here = {path: blob for path, (_, _, _, blob) in changes.items() if path in held}
    gone = sorted(path for path, (_, mode, _, _) in changes.items() if mode == "000000")
    before, never_there = tree(repo, base)
    beside = sorted(path for path in here if path in left_out)
    lost = sorted(path for path in changes if (path in left_out and path not in held) or (path in never_there and path not in before))
    if lost:
        raise Stop(1, f"Lore can't hold these, so this work goes through Git:\n{named(lost)}")
    old = {blob: hashlib.sha256(data).hexdigest() for blob, data in contents(repo, sorted({before[path] for path in changes if path in before}))}
    now, marks = server.files()
    other = sorted(path for path in changes if now.get(path) != old.get(before.get(path)))
    if other:
        raise Stop(3, f"Lore has other versions of these than {base[:9]}, where your work begins; bring it up to main first:\n{named(other)}")
    by_blob = {}
    for path, blob in here.items():
        by_blob.setdefault(blob, []).append(path)
    words = git(repo, "log", "-1", "--format=%B", commit).decode(errors="replace").strip()
    body = packed(
        words.encode()[:4000].decode(errors="ignore"),
        ((path, data) for blob, data in contents(repo, list(by_blob)) for path in by_blob[blob]),
        gone,
        {path: marks.get(path, "") for path in changes},
        branch,
    )
    try:
        answer = json.loads(server.ask("/change-sets", body))
    except (OSError, ValueError, http.client.HTTPException) as error:
        raise Stop(1, f"no answer from the server ({error}). If {branch} is in the project now, the change went in unheard: send it as {args.name}-2, and ask a person to reject {branch}") from None
    revision = answer["revision"]
    if answer.get("unchanged"):
        raise Stop(1, "this is on that branch already")
    os.makedirs(notes_of(args), exist_ok=True)
    save(os.path.join(notes_of(args), revision), {"commit": commit, "base": base, "branch": branch})
    print(f"revision {revision}\n  on {branch}: {len(here)} files, {len(gone)} removed, {len(body) / 1e6:.2f} MB")
    if beside:
        print("  only their mark as a program can't be seen in Lore:\n" + named(beside))


def written(repo, base, files, like):
    """The tree of `base` with these files: {path: bytes, or None when it goes}."""
    index = os.path.join(git(repo, "rev-parse", "--absolute-git-dir").decode().strip(), f"lore-review-{os.getpid()}.index")
    env = {**os.environ, "GIT_INDEX_FILE": index}
    def run(*args, data=None):
        done = subprocess.run(["git", "-C", repo, *args], input=data, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env)
        if done.returncode:
            raise Stop(1, f"git {args[0]}: {done.stderr.decode(errors='replace').strip()}")
        return done.stdout.decode().strip()
    try:
        run("read-tree", base)
        lines = []
        for path, data in files.items():
            if data is None:
                lines.append(f"0 {'0' * 40}\t{path}\0")
                continue
            blob = run("hash-object", "-w", "--stdin", "--no-filters", data=data)
            mode = (entry(repo, like, path) or entry(repo, base, path) or ("100644",))[0]
            lines.append(f"{mode} {blob}\t{path}\0")
        # What goes comes first: a file may stand where a folder was.
        run("update-index", "-z", "--index-info", data="".join(sorted(lines, key=lambda line: line[0] != "0")).encode())
        return run("write-tree")
    finally:
        if os.path.exists(index):
            os.remove(index)


def take(args, server):
    repo = args.git
    tip = git(repo, "rev-parse", "--verify", args.onto + "^{commit}").decode().strip()
    feed, since = [], 0
    while True:
        page = json.loads(server.ask(f"/changes?since={since}"))
        feed += page["changes"]
        if not page["changes"] or page["latestSeq"] <= since:
            break
        since = page["latestSeq"]
    for revision in args.revision:
        try:
            with open(os.path.join(notes_of(args), revision)) as file:
                sent = json.load(file)
        except FileNotFoundError:
            raise Stop(1, f"{revision} was not sent from here") from None
        lines = {line["path"]: line for line in feed if line["revision"] == revision}
        files = {}
        for path, line in lines.items():
            files[path] = None if line["action"] == "delete" else server.ask(f"/files/{urllib.parse.quote(path)}?revision={revision}")
            if files[path] is not None and hashlib.sha256(files[path]).hexdigest() != line["etag"]:
                raise Stop(1, f"{path} came back from Lore with other bytes")
        made = written(repo, sent["base"], files, sent["commit"])
        wrong = touched(repo, made, sent["commit"])
        if wrong:
            raise Stop(1, f"NOT THE SAME as what was sent, {len(wrong)} files:\n{named(sorted(wrong))}")
        who = git(repo, "log", "-1", "--format=%an%x00%ae%x00%aI%x00%B", sent["commit"]).decode().split("\0", 3)
        env = {**os.environ, "GIT_AUTHOR_NAME": who[0], "GIT_AUTHOR_EMAIL": who[1], "GIT_AUTHOR_DATE": who[2], "GIT_COMMITTER_NAME": who[0], "GIT_COMMITTER_EMAIL": who[1]}
        def commit(held, parent):
            done = subprocess.run(["git", "-C", repo, "commit-tree", held, "-p", parent], input=who[3].rstrip("\n").encode() + b"\n", stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env)
            if done.returncode:
                raise Stop(1, f"git commit-tree: {done.stderr.decode(errors='replace').strip()}")
            return done.stdout.decode().strip()
        if tip != sent["base"]:
            merged = subprocess.run(["git", "-C", repo, "merge-tree", "--write-tree", "--name-only", "--no-messages", "--merge-base", sent["base"], tip, commit(made, sent["base"])], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
            if merged.returncode == 1:
                raise Stop(3, f"{revision[:9]} ({who[3].splitlines()[0]}) doesn't fit onto {tip[:9]}, in:\n{named(merged.stdout.splitlines()[1:])}")
            if merged.returncode:
                raise Stop(1, f"git merge-tree: {merged.stderr.strip()}")
            made = merged.stdout.split()[0]
        tip = commit(made, tip)
        print(f"{tip} {who[3].splitlines()[0]}")
    git(repo, "update-ref", args.ref, tip)
    print(f"{args.ref} is at {tip[:9]}")


def main():
    options = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    for name in ("server", "project", "git", "token-file", "state"):
        options.add_argument("--" + name, required=True)
    what = options.add_subparsers(dest="what", required=True)
    one = what.add_parser("send")
    one.add_argument("--name", required=True)
    one.add_argument("--commit", required=True)
    one.add_argument("--main", default="origin/main")
    two = what.add_parser("take")
    two.add_argument("--onto", default="origin/main")
    two.add_argument("--ref", required=True)
    two.add_argument("revision", nargs="+")
    args = options.parse_args()
    args.git, args.state, args.token_file = (os.path.expanduser(path) for path in (args.git, args.state, args.token_file))
    try:
        with open(args.token_file) as file:
            server = Server(args.server, args.project, file.read().strip())
        {"send": send, "take": take}[args.what](args, server)
    except (OSError, ValueError) as error:
        print(f"stopped: {error}", file=sys.stderr)
        return 1
    except Stop as stop:
        print(f"stopped: {stop}", file=sys.stderr)
        return stop.code
    return 0


if __name__ == "__main__":
    sys.exit(main())
