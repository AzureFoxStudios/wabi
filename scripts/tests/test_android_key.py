"""The key of the Android app: scripts/make-android-key.sh against a GitHub made of files, at a terminal
made for the test, and scripts/sign-android-apk.sh with a stand-in for Android's signing tool."""
import base64
import json
import os
import pathlib
import pty
import re
import shutil
import stat
import subprocess
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
MAKE, SIGN = ROOT / 'scripts' / 'make-android-key.sh', ROOT / 'scripts' / 'sign-android-apk.sh'
WORKFLOWS = ROOT / '.github' / 'workflows'

# Knows only what the script asks for. What is set stands in state.json, every call in calls.
GITHUB = r'''#!/usr/bin/env python3
import json, os, pathlib, sys
hub, words = pathlib.Path(os.environ['HUB']), sys.argv[1:]
state = json.loads((hub / 'state.json').read_text())
with (hub / 'calls').open('a') as calls: calls.write(' '.join(words) + '\n')
def missing(): sys.exit('gh: Not Found (HTTP 404)')
def after(word): return words[words.index(word) + 1]
path = next((word for word in words if word.startswith('repos/')), '')
if words[0] == 'auth': pass
elif words[:2] == ['secret', 'set'] and after('--env') == 'android-signing':
    if state['breaks_at'] == words[2]: sys.exit('error connecting to api.github.com')
    state['secrets'][words[2]] = sys.stdin.read()
elif words[:2] == ['variable', 'set']: state['variables'][words[2]] = after('--body')
elif path.endswith('/deployment-branch-policies'):
    if 'POST' in words: state['who_may'].append(next(word[5:] for word in words if word.startswith('name=')))
    else: print('\n'.join(state['who_may']))
elif path.endswith('/environments/android-signing/secrets'):
    if state['closed'] is None: missing()
    print('\n'.join(state['secrets']))
elif path.endswith('/environments/android-signing') and 'PUT' in words: state['closed'] = json.load(sys.stdin)
elif '/actions/variables/' in path: print(state['variables'].get(path.split('/')[-1]) or missing())
elif path.count('/') == 2: print('true')
else: sys.exit('the stand-in for gh does not know: ' + ' '.join(words))
(hub / 'state.json').write_text(json.dumps(state))
'''
NOTHING = {'closed': None, 'who_may': [], 'secrets': {}, 'variables': {}, 'breaks_at': ''}

# Opens the key file as Android's own tool does, with that password and that name in it.
APKSIGNER = r'''#!/usr/bin/env bash
set -euo pipefail
if [ "$1" = verify ]; then cat "${@: -1}"; exit; fi
[ "$2 $4 $6 $8 ${10}" = '--ks --ks-type --ks-key-alias --ks-pass --out' ]
openssl pkcs12 -in "$3" -passin "$9" -nokeys -clcerts 2> /dev/null > "${11}.pem"
grep -q "friendlyName: $7" "${11}.pem"
print=$(openssl x509 -in "${11}.pem" -noout -fingerprint -sha256 | sed 's/.*=//; s/://g' | tr A-F a-f)
echo "Signer #1 certificate SHA-256 digest: $print" > "${11}"
'''


def program(path, text):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text)
    path.chmod(0o755)


class AndroidKey(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.shared = tempfile.TemporaryDirectory()
        cls.addClassCleanup(cls.shared.cleanup)
        cls.key = pathlib.Path(cls.shared.name, 'key')
        cls.made = subprocess.run([str(MAKE), '--only-files', str(cls.key)], capture_output=True, text=True, timeout=120)

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.home = pathlib.Path(folder.name)
        self.folder, self.hub = self.home / 'wabi-android-key', self.home / 'hub'
        program(self.home / 'bin' / 'gh', GITHUB)
        self.hub.mkdir()
        self.github(**NOTHING)
        self.env = {'PATH': f'{self.home / "bin"}:{os.environ["PATH"]}', 'HOME': str(self.home), 'HUB': str(self.hub)}

    def github(self, **changes):
        file = self.hub / 'state.json'
        state = {**(json.loads(file.read_text()) if file.exists() else {}), **changes}
        file.write_text(json.dumps(state))
        return state

    def calls(self):
        file = self.hub / 'calls'
        return file.read_text() if file.exists() else ''

    def by_hand(self, typed):
        """As somebody at a terminal: the exit code, and everything that was on the screen."""
        near, far = pty.openpty()
        script = subprocess.Popen([str(MAKE)], stdin=far, stdout=far, stderr=far, env=self.env, start_new_session=True)
        os.close(far)
        os.write(near, f'{typed}\n'.encode())
        seen = b''
        try:
            while part := os.read(near, 4096):
                seen += part
        except OSError:
            pass  # Linux says so when nobody writes there any more
        os.close(near)
        return script.wait(timeout=60), seen.decode()

    def secret(self, folder):
        return (folder / 'password.txt').read_text(), base64.b64encode((folder / 'wabi-android.p12').read_bytes()).decode()

    def test_the_key_lasts_and_is_for_its_owner_alone(self):
        self.assertEqual((self.made.returncode, self.made.stdout, self.made.stderr), (0, '', ''))
        self.assertEqual({file.name for file in self.key.iterdir()}, {'wabi-android.p12', 'password.txt', 'certificate.pem', 'fingerprint.txt'})
        self.assertEqual(stat.S_IMODE(self.key.stat().st_mode), 0o700)
        for file in self.key.iterdir():
            self.assertEqual(stat.S_IMODE(file.stat().st_mode), 0o600, file.name)
        years = subprocess.run(['openssl', 'x509', '-in', str(self.key / 'certificate.pem'), '-noout', '-checkend', str(25 * 365 * 86400)], capture_output=True)
        self.assertEqual(years.returncode, 0)
        again = subprocess.run([str(MAKE), '--only-files', str(self.key)], capture_output=True, text=True)
        self.assertEqual(again.returncode, 1)

    def test_github_gets_the_key_and_only_builds_of_main_can_use_it(self):
        code, seen = self.by_hand('yes')
        self.assertEqual(code, 0, seen)
        password, key = self.secret(self.folder)
        state, print_ = self.github(), (self.folder / 'fingerprint.txt').read_text().strip()
        self.assertEqual(state['secrets'], {'WABI_ANDROID_KEY': key, 'WABI_ANDROID_KEY_PASSWORD': password})
        self.assertEqual(state['variables'], {'WABI_ANDROID_CERT_SHA256': print_})
        self.assertEqual((state['closed'], state['who_may']), ({'deployment_branch_policy': {'protected_branches': False, 'custom_branch_policies': True}}, ['main']))
        calls = self.calls()
        self.assertLess(calls.index('name=main'), calls.index('secret set'), 'closed for the others before the key goes in')
        for hidden in (password, key):
            self.assertNotIn(hidden, seen + calls)
        self.assertIn('two copies', seen)
        self.assertIn(print_, seen)

        code, seen = self.by_hand('yes')
        self.assertEqual((code, self.github()), (0, state), seen)

    def test_without_a_yes_and_without_a_terminal_nothing_happens(self):
        for typed in ('', 'no', 'y'):
            code, seen = self.by_hand(typed)
            self.assertEqual((code, self.github(), self.folder.exists()), (1, NOTHING, False), seen)
        before = self.calls()
        alone = subprocess.run([str(MAKE)], input='yes\n', env=self.env, capture_output=True, text=True)
        self.assertEqual((alone.returncode, self.calls(), self.folder.exists()), (1, before, False), alone.stderr)

    def test_cut_off_in_the_middle_it_goes_on_with_the_same_key(self):
        self.github(breaks_at='WABI_ANDROID_KEY_PASSWORD')
        code, seen = self.by_hand('yes')
        self.assertNotEqual(code, 0, seen)
        self.assertEqual(self.github()['variables'], {}, 'it says so only when all of it is there')
        password, key = self.secret(self.folder)
        self.github(breaks_at='')
        code, seen = self.by_hand('yes')
        self.assertEqual(code, 0, seen)
        self.assertEqual(self.github()['secrets'], {'WABI_ANDROID_KEY': key, 'WABI_ANDROID_KEY_PASSWORD': password})

    def test_there_is_never_a_second_key(self):
        for held in ({'variables': {'WABI_ANDROID_CERT_SHA256': 'ab' * 32}}, {'closed': {}, 'secrets': {'WABI_ANDROID_KEY': 'of another computer'}}):
            before = self.github(**{**NOTHING, **held})
            code, seen = self.by_hand('yes')
            self.assertEqual((code, self.github(), self.folder.exists()), (1, before, False), seen)

    def test_the_key_stays_here_while_others_than_main_could_use_it(self):
        self.github(closed={}, who_may=['main', 'feature/*'])
        code, seen = self.by_hand('yes')
        self.assertEqual((code, self.github()['secrets']), (1, {}), seen)

    def sign(self, **given):
        program(self.home / 'sdk' / 'build-tools' / '36.0.0' / 'apksigner', APKSIGNER)
        before, after = self.home / 'in.apk', self.home / 'out.apk'
        before.write_text(f'Signer #1 certificate SHA-256 digest: {"cd" * 32}\n')
        return subprocess.run([str(SIGN), str(before), str(after)], env={'PATH': os.environ['PATH'], 'ANDROID_HOME': str(self.home / 'sdk'), **given}, capture_output=True, text=True)

    def test_an_app_with_another_key_is_noticed(self):
        password, key = self.secret(self.key)
        print_ = (self.key / 'fingerprint.txt').read_text().strip()
        ours = self.sign(WABI_ANDROID_KEY=key, WABI_ANDROID_KEY_PASSWORD=password, WABI_ANDROID_CERT_SHA256=print_)
        self.assertEqual(ours.returncode, 0, ours.stderr)
        self.assertIn(print_, ours.stdout)
        self.assertNotIn(password, ours.stdout + ours.stderr)
        before_there_was_one = self.sign(WABI_ANDROID_KEY='', WABI_ANDROID_CERT_SHA256='')
        self.assertEqual(before_there_was_one.returncode, 0, before_there_was_one.stderr)
        self.assertIn('cd' * 32, before_there_was_one.stdout)
        self.assertEqual(self.sign(WABI_ANDROID_KEY='', WABI_ANDROID_CERT_SHA256=print_).returncode, 1, 'the key got lost')
        self.assertEqual(self.sign(WABI_ANDROID_KEY=key, WABI_ANDROID_KEY_PASSWORD=password, WABI_ANDROID_CERT_SHA256='ef' * 32).returncode, 1)

    def test_only_the_job_that_publishes_main_ever_sees_the_key(self):
        seeing = []
        for path in sorted(WORKFLOWS.glob('*.yml')):
            jobs = path.read_text().split('\njobs:\n')[-1]
            seeing += [(path.name, job) for job in re.split(r'(?m)^(?=  [\w-]+:\s*$)', jobs) if 'secrets.WABI_ANDROID_KEY' in job]
        self.assertEqual([name for name, _ in seeing], ['mobile-native-build.yml'])
        self.assertIn("\n    if: github.ref == 'refs/heads/main'", seeing[0][1])
        self.assertIn('\n    environment: android-signing\n', seeing[0][1])


if __name__ == '__main__':
    unittest.main()
