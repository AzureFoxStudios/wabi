"""scripts/lore_from_git.py against a stand-in for the server: what it sends, when it stops,
and what it does when the answer to a change that went in was lost."""
import hashlib
import http.server
import io
import json
import os
import pathlib
import subprocess
import tempfile
import threading
import unittest
import urllib.parse
import zipfile

SCRIPT = pathlib.Path(__file__).resolve().parents[1] / 'lore_from_git.py'
LARGE = 100


class Project(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        files = self.server.files
        where = urllib.parse.urlsplit(self.path)
        if where.path.endswith('/changes'):
            since = int(where.query.split('=')[1])
            lines = self.server.feed[since:since + 2]
            return self.say(200, json.dumps({'changes': lines, 'latestSeq': since + len(lines)}).encode())
        if where.query:
            return self.say(200, self.server.kept[where.query.split('=')[1]][urllib.parse.unquote(where.path.split('/files/', 1)[1])])
        if self.path.endswith('/manifest'):
            return self.say(200, json.dumps({'files': [{'path': path, 'etag': mark} for path, mark in self.marks().items()]}).encode())
        self.say(200, files[urllib.parse.unquote(self.path.split('/files/', 1)[1])])

    def marks(self):
        return {path: ('q-' if len(data) > LARGE else '') + hashlib.sha256(data).hexdigest() for path, data in self.server.files.items()}

    def do_POST(self):
        archive = zipfile.ZipFile(io.BytesIO(self.rfile.read(int(self.headers['content-length']))))
        head = json.loads(archive.read('change.json'))
        sent = {name[len('files/'):]: archive.read(name) for name in archive.namelist() if name != 'change.json'}
        now = self.marks()
        if any(now.get(path, '') != mark for path, mark in head['expect'].items()):
            return self.say(409, b'{"type": "StaleEtag"}')
        self.server.changes.append((head['message'], sorted(sent), head['remove'], self.headers['authorization']))
        revision = f'{len(self.server.changes):064x}'
        self.server.kept[revision] = sent
        self.server.feed += [{'path': path, 'action': 'upload', 'etag': hashlib.sha256(data).hexdigest(), 'revision': revision} for path, data in sent.items()]
        self.server.feed += [{'path': path, 'action': 'delete', 'etag': None, 'revision': revision} for path in head['remove']]
        if not head['branch']:
            for path in head['remove']:
                self.server.files.pop(path, None)
            self.server.files.update(sent)
        if self.server.hang_up:
            self.server.hang_up = False
            self.close_connection = True
            return
        self.say(200, json.dumps({'revision': revision}).encode())

    def say(self, status, body):
        self.send_response(status)
        self.send_header('content-length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *_):
        pass


class LoreFromGit(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.home = pathlib.Path(folder.name)
        self.repo = self.home / 'repo'
        self.repo.mkdir()
        self.git('init', '-q', '-b', 'main')
        (self.home / 'token').write_text('wblore_x\n')
        self.server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Project)
        self.server.files, self.server.changes, self.server.hang_up, self.server.feed, self.server.kept = {}, [], False, [], {}
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)

    def git(self, *args):
        who = ['-c', 'user.name=a', '-c', 'user.email=a@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false']
        return subprocess.run(['git', *who, *args], cwd=self.repo, check=True, capture_output=True, text=True).stdout.strip()

    def commit(self, words, files):
        for path, data in files.items():
            file = self.repo / path
            if data is None:
                file.unlink()
                continue
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_bytes(data)
        self.git('add', '-A')
        self.git('commit', '-q', '-m', words)
        return self.git('rev-parse', 'HEAD')

    def run_it(self, *args, status=0, script='lore_from_git.py'):
        if script == 'lore_from_git.py':
            args = ('--commit', 'main', *args)
        done = subprocess.run(['python3', SCRIPT.with_name(script), '--server', f'http://127.0.0.1:{self.server.server_port}',
                               '--project', '7', '--git', self.repo, '--token-file', self.home / 'token',
                               '--state', self.home / 'state', *args], capture_output=True, text=True)
        self.assertEqual(done.returncode, status, done.stdout + done.stderr)
        return done.stdout + done.stderr

    def test_one_change_per_commit_with_exactly_what_changed(self):
        first = {'a ü.txt': b'one\r\n', 'same': b'same', 'big': b'x' * (LARGE + 1), 'gone': b'gone', 'empty/.gitkeep': b''}
        self.commit('first', first)
        self.server.files = {'same': b'same', 'big': first['big'], 'old': b'old', 'only here': b'kept'}
        (self.home / 'keep').write_text('only here\n')

        self.assertIn('no state yet', self.run_it(status=1))
        self.assertIn('- old', self.run_it('--dry-run', '--names', '--keep', self.home / 'keep'))
        self.assertEqual(self.server.changes, [])
        self.run_it('--begin', '--keep', self.home / 'keep')
        self.assertEqual(self.server.files, {**first, 'only here': b'kept'})
        _, sent, removed, key = self.server.changes[0]
        self.assertEqual((sent, removed, key), (['a ü.txt', 'empty/.gitkeep', 'gone'], ['old'], 'Bearer wblore_x'))

        self.commit('second', {'gone': None, 'big': b'y' * (LARGE + 1)})
        third = self.commit('third', {'same': b'other'})
        self.run_it()
        self.assertEqual([change[1:3] for change in self.server.changes[1:]], [(['big'], ['gone']), (['same'], [])])
        self.assertIn(third[:9], self.server.changes[2][0])
        self.assertIn('only here', self.server.files)
        self.run_it()
        self.assertEqual(len(self.server.changes), 3)

    def test_it_goes_back_only_when_told_to(self):
        old = self.commit('first', {'a': b'1'})
        self.run_it('--begin')
        self.commit('second', {'a': b'2', 'b': b'2'})
        self.run_it()
        self.assertIn('--back', self.run_it('--commit', old, status=1))
        self.assertEqual(self.server.files, {'a': b'2', 'b': b'2'})
        self.git('checkout', '-q', '-b', 'aside', old)
        aside = self.commit('aside', {'c': b'3'})
        self.assertIn('--back', self.run_it('--commit', aside, status=1))
        self.assertEqual(self.server.files, {'a': b'2', 'b': b'2'})
        self.run_it('--commit', old, '--back')
        self.assertEqual(self.server.files, {'a': b'1'})

    def test_it_stops_when_somebody_changed_the_project(self):
        self.commit('first', {'a': b'1', 'b': b'1'})
        self.run_it('--begin')
        self.server.files['b'] = b'by a person'
        self.commit('second', {'a': b'2'})
        told = self.run_it(status=3)
        self.assertIn('  b', told)
        self.assertEqual((len(self.server.changes), self.server.files['b']), (1, b'by a person'))

    def test_a_change_that_went_in_unheard_is_not_taken_for_somebody_elses(self):
        self.commit('first', {'a': b'1'})
        self.run_it('--begin')
        before = (self.home / 'state').read_text()
        self.commit('second', {'a': b'2'})
        self.server.hang_up = True
        self.assertIn('no answer', self.run_it())
        # The same, but the script itself ended before it could look again.
        after = json.loads((self.home / 'state').read_text())
        (self.home / 'state').write_text(json.dumps({**json.loads(before), 'sending': after}))
        self.run_it()
        self.assertEqual(len(self.server.changes), 2)

    def test_links_and_reserved_names_are_named_and_left_out(self):
        (self.repo / 'link').symlink_to('a')
        self.commit('first', {'a': b'1', 'deep/.wabiignore': b'x'})
        told = self.run_it('--begin')
        self.assertIn('a link: 1', told)
        self.assertIn('a name Lore keeps for itself: 1', told)
        self.assertEqual(self.server.files, {'a': b'1'})

    def test_work_goes_to_a_review_branch_and_comes_back_as_the_same_commit(self):
        self.commit('first', {'win.txt': b'a\r\nb\r\n', 'run.sh': b'#!/bin/sh\n', 'old/name': b'n', 'big': b'x' * (LARGE + 1), 'long': b'1\n2\n3\n4\n5\n6\n7\n8\n9\n'})
        (self.repo / 'run.sh').chmod(0o755)
        (self.repo / 'link').symlink_to('run.sh')
        self.commit('marks', {})
        self.run_it('--begin')
        before = dict(self.server.files)

        self.git('checkout', '-q', '-b', 'one')
        one = self.commit('A few files\n\nWhy: Ünï.', {'win.txt': b'a\r\nc\r\n', 'run.sh': b'#!/bin/bash\n', 'old/name': None, 'new/näme': b'n', 'big': b'y' * (LARGE + 1),
                                                      'bytes': bytes(range(256)), 'empty': b'', 'long': b'one\n2\n3\n4\n5\n6\n7\n8\n9\n'})
        self.git('checkout', '-q', '-b', 'two', 'main')
        self.commit('Second', {'long': b'1\n2\n3\n4\n5\n6\n7\n8\nnine\n'})
        self.git('checkout', '-q', '-b', 'clash', 'main')
        self.commit('Clash', {'long': b'eins\n2\n3\n4\n5\n6\n7\n8\n9\n'})
        sent = [self.run_it('send', '--main', 'main', '--name', name, '--commit', name, script='lore_review.py').split()[1] for name in ('one', 'two', 'clash')]
        self.assertEqual(self.server.files, before)
        self.assertIn(sent[0], self.run_it('send', '--main', 'main', '--name', 'one', '--commit', 'one', script='lore_review.py'), 'the same call again gives the same number')
        self.assertIn('one-2', self.run_it('send', '--main', 'main', '--name', 'one', '--commit', 'two', script='lore_review.py', status=1))

        self.server.hang_up = True
        self.assertIn('send it as unheard-2', self.run_it('send', '--main', 'main', '--name', 'unheard', '--commit', 'two', script='lore_review.py', status=1))

        take = ('take', '--onto', 'main', '--ref', 'refs/heads/back')
        self.assertIn('  long', self.run_it(*take, sent[0], sent[2], script='lore_review.py', status=3))
        self.assertEqual(self.git('branch', '--list', 'back'), '')
        self.run_it(*take, sent[0], sent[1], script='lore_review.py')
        self.assertEqual(self.git('rev-parse', 'back~2', 'back~1^{tree}'), self.git('rev-parse', 'main', one + '^{tree}'))
        told = '--format=%an %ae %aI %B'
        self.assertEqual(self.git('log', '-1', told, 'back~1'), self.git('log', '-1', told, one))
        self.assertEqual(self.git('show', 'back:long'), 'one\n2\n3\n4\n5\n6\n7\n8\nnine')
        self.assertEqual(self.git('diff', '--name-only', 'back~1', 'back'), 'long')

        # main moved, and Lore with it: work from before is brought up to main first.
        self.git('checkout', '-q', 'main')
        self.commit('Meanwhile', {'long': b'other\n'})
        self.run_it()
        self.assertIn('  long', self.run_it('send', '--main', 'main', '--name', 'late', '--commit', 'two', script='lore_review.py', status=3))
        self.git('checkout', '-q', '-b', 'linked', 'main')
        (self.repo / 'link').unlink()
        self.commit('A link less', {})
        self.assertIn('  link', self.run_it('send', '--main', 'main', '--name', 'link', '--commit', 'linked', script='lore_review.py', status=1))


if __name__ == '__main__':
    unittest.main()
