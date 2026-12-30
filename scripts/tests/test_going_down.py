"""scripts/going-down.sh against a stand-in for the operator door: what it sends, where the
secret comes from, that the secret is on no command line, and what it says when nobody was told."""
import http.server
import json
import os
import pathlib
import subprocess
import tempfile
import threading
import unittest

SCRIPT = pathlib.Path(__file__).resolve().parents[1] / 'going-down.sh'
SECRET = 'a "quoted" \\ secret for the test'


class Door(http.server.BaseHTTPRequestHandler):
    def answer(self):
        body = self.rfile.read(int(self.headers.get('content-length') or 0)).decode()
        self.server.seen.append((self.command, self.path, self.headers.get('x-operator-secret'), body))
        self.server.commands.append(subprocess.run(['ps', '-ww', '-eo', 'args'], capture_output=True, text=True).stdout)
        said = json.dumps(self.server.said).encode()
        self.send_response(self.server.status)
        self.send_header('content-length', str(len(said)))
        self.end_headers()
        self.wfile.write(said)

    do_POST = do_DELETE = answer

    def log_message(self, *_):
        pass


class GoingDown(unittest.TestCase):
    def setUp(self):
        self.door = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Door)
        self.door.seen, self.door.commands, self.door.status, self.door.said = [], [], 200, {'success': True}
        threading.Thread(target=self.door.serve_forever, daemon=True).start()
        self.addCleanup(self.door.server_close)
        self.addCleanup(self.door.shutdown)

    def run_script(self, *args, **settings):
        env = {'PATH': os.environ['PATH'], 'WABI_OPERATOR_PORT': str(self.door.server_port), **settings}
        return subprocess.run([str(SCRIPT), *args], env=env, capture_output=True, text=True, timeout=30)

    def test_tells_both_times_and_keeps_the_secret_off_the_command_line(self):
        done = self.run_script('0', '5', WABI_OPERATOR_SECRET=SECRET)
        self.assertEqual((done.returncode, done.stderr), (0, ''))
        self.assertEqual(self.door.seen, [('POST', '/api/operator/downtime', SECRET, '{"inSeconds":0,"forSeconds":300}')])
        self.assertNotIn(SECRET, self.door.commands[0] + done.stdout)

    def test_takes_it_back(self):
        done = self.run_script('cancel', WABI_OPERATOR_SECRET=SECRET)
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual(self.door.seen, [('DELETE', '/api/operator/downtime', SECRET, '')])

    def test_reads_the_secret_from_a_settings_file_and_never_runs_it(self):
        with tempfile.TemporaryDirectory() as folder:
            file, ran = pathlib.Path(folder, 'operator.env'), pathlib.Path(folder, 'ran')
            for written in ('plain-secret', '"plain-secret"', "'plain-secret'"):
                file.write_text(f'# WABI_OPERATOR_SECRET=old\ntouch {ran}\nWABI_OPERATOR_SECRET={written}\nOTHER=1\n')
                done = self.run_script('0', '1', WABI_ENV_FILE=str(file))
                self.assertEqual(done.returncode, 0, done.stderr)
                self.assertEqual(self.door.seen[-1][2], 'plain-secret')
            self.assertFalse(ran.exists())

    def test_says_when_nobody_was_told(self):
        for status, words in ((404, 'too old'), (403, 'Wrong secret'), (400, 'Wrong secret')):
            self.door.status, self.door.said = status, {'error': 'Wrong secret'}
            done = self.run_script('0', '5', WABI_OPERATOR_SECRET=SECRET)
            self.assertEqual(done.returncode, 1)
            self.assertIn('Nobody was told', done.stderr)
            self.assertIn(words, done.stderr)
        self.assertEqual(self.run_script('0', '5').returncode, 1, 'no secret')
        self.assertEqual(self.run_script('0', '5', WABI_OPERATOR_SECRET=SECRET, WABI_OPERATOR_PORT='1').returncode, 1, 'no door')

    def test_refuses_what_makes_no_sense_before_it_knocks(self):
        for args in ((), ('5',), ('61', '5'), ('5', '0'), ('5', '241'), ('soon', '5'), ('-1', '5'), ('1', '2', '3')):
            self.assertNotEqual(self.run_script(*args, WABI_OPERATOR_SECRET=SECRET).returncode, 0, args)
        self.assertEqual(self.door.seen, [])


if __name__ == '__main__':
    unittest.main()
