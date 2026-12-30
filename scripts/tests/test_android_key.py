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
if state['breaks_at'] in words: sys.exit('error connecting to api.github.com')
if words[0] == 'auth': pass
elif words[:2] == ['secret', 'set'] and after('--env') == 'android-signing': state['secrets'][words[2]] = sys.stdin.read()
elif words[:2] == ['variable', 'set']: state['variables'][words[2]] = after('--body')
elif path.endswith('/deployment-branch-policies'):
    given = dict(word.split('=', 1) for word in words if '=' in word)
    if 'POST' in words: state['who_may'].append(given['type'] + ' ' + given['name'])
    else: print('\n'.join(state['who_may']))
elif path.endswith('/environments/android-signing/secrets'):
    if state['closed'] is None: missing()
    print('\n'.join(state['secrets']))
elif path.endswith('/environments/android-signing') and 'PUT' in words: state['closed'] = json.load(sys.stdin)
elif path.endswith('/environments/android-signing'):
    if state['closed'] is None: missing()
    print('true' if state['closed'].get('deployment_branch_policy', {}).get('custom_branch_policies') else 'null')
elif '/actions/variables/' in path: print(state['variables'].get(path.split('/')[-1]) or missing())
elif path.count('/') == 2: print('true')
else: sys.exit('the stand-in for gh does not know: ' + ' '.join(words))
(hub / 'state.json').write_text(json.dumps(state))
'''
NOTHING = {'closed': None, 'who_may': [], 'secrets': {}, 'variables': {}, 'breaks_at': ''}
CLOSED = {'deployment_branch_policy': {'protected_branches': False, 'custom_branch_policies': True}}

# Opens the key file as Android's own tool does, with that password and that name in it. What it signs says so in
# the words of build tools 37, one line for each way it is signed; the unsigned app below has those of older tools.
APKSIGNER = r'''#!/usr/bin/env bash
set -euo pipefail
if [ "$1" = verify ]; then cat "${@: -1}"; exit; fi
[ "$2 $4 $6 $8 ${10}" = '--ks --ks-type --ks-key-alias --ks-pass --out' ]
openssl pkcs12 -in "$3" -passin "$9" -nokeys -clcerts 2> /dev/null > "${11}.pem"
grep -q "friendlyName: $7" "${11}.pem"
print=$(openssl x509 -in "${11}.pem" -noout -fingerprint -sha256 | sed 's/.*=//; s/://g' | tr A-F a-f)
for way in V2 V3.0; do echo "$way Signer: certificate SHA-256 digest: $print"; done > "${11}"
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
        self.assertEqual((state['closed'], state['who_may']), (CLOSED, ['branch main']))
        calls = self.calls()
        self.assertLess(calls.index('name=main'), calls.index('secret set'), 'closed for the others before the key goes in')
        for hidden in (password, key):
            self.assertNotIn(hidden, seen + calls)
        self.assertRegex(seen, r'(?m)^You need two copies')
        self.assertIn(print_, seen)

        (self.hub / 'calls').unlink()
        code, seen = self.by_hand('')
        self.assertEqual((code, self.github()), (0, state), seen)
        self.assertIn('GitHub has this key already', seen)
        for change in ('PUT', 'POST', ' set '):
            self.assertNotIn(change, self.calls())

        # Somebody deletes the environment, or opens it for every branch.
        for lost in ({'closed': None, 'who_may': [], 'secrets': {}}, {'secrets': {'WABI_ANDROID_KEY': key}}, {'closed': {}, 'who_may': []}):
            before = self.github(**{**state, **lost})
            code, seen = self.by_hand('no')
            self.assertEqual((code, self.github()), (1, before), seen)
            code, seen = self.by_hand('yes')
            self.assertEqual((code, self.github()), (0, state), seen)

        # The second copy is for this.
        (self.folder / 'wabi-android.p12').rename(self.home / 'gone')
        code, seen = self.by_hand('yes')
        self.assertEqual((code, self.github()), (1, state), seen)
        self.assertIn('wabi-android.p12 is missing', seen)

    def test_without_a_yes_and_without_a_terminal_nothing_happens(self):
        for typed in ('', 'no', 'y'):
            code, seen = self.by_hand(typed)
            self.assertEqual((code, self.github(), self.folder.exists()), (1, NOTHING, False), seen)
        before = self.calls()
        alone = subprocess.run([str(MAKE)], input='yes\n', env=self.env, capture_output=True, text=True)
        self.assertEqual((alone.returncode, self.calls(), self.folder.exists()), (1, before, False), alone.stderr)

    def test_cut_off_in_the_middle_it_goes_on_with_the_same_key(self):
        made = None
        for step in ('PUT', 'POST', 'WABI_ANDROID_KEY_PASSWORD', 'WABI_ANDROID_KEY', 'WABI_ANDROID_CERT_SHA256'):
            self.github(**{**NOTHING, 'breaks_at': step})
            code, seen = self.by_hand('yes')
            self.assertNotEqual(code, 0, f'{step}: {seen}')
            self.assertRegex(seen, r'(?m)^Not finished. The key is in \S+/wabi-android-key: keep that folder', step)
            password, key = self.secret(self.folder)
            made = made or key
            self.assertEqual(key, made, step)
            half = self.github(breaks_at='')
            # Without the key a build signs as before in between. With the key alone it makes no file: that one could be any key.
            build = self.sign(**half['secrets'], **half['variables'])
            signs = 'WABI_ANDROID_KEY' not in half['secrets']
            self.assertEqual((build.returncode, 'cd' * 32 in build.stdout), (0, True) if signs else (1, False), f'{step}: {build.stdout}{build.stderr}')
            code, seen = self.by_hand('yes')
            self.assertEqual(code, 0, f'{step}: {seen}')
            self.assertNotIn('Not finished', seen)
            whole = self.github()
            self.assertEqual((whole['secrets'], whole['who_may']), ({'WABI_ANDROID_KEY': key, 'WABI_ANDROID_KEY_PASSWORD': password}, ['branch main']), step)

    def test_there_is_never_a_second_key(self):
        others = {'closed': CLOSED, 'who_may': ['branch main'], 'secrets': {'WABI_ANDROID_KEY': 'of another computer', 'WABI_ANDROID_KEY_PASSWORD': 'its password'}}
        in_use = {'variables': {'WABI_ANDROID_CERT_SHA256': 'ab' * 32}}
        for held in (in_use, others, {**others, **in_use}):
            before = self.github(**{**NOTHING, **held})
            code, seen = self.by_hand('yes')
            self.assertEqual((code, self.github(), self.folder.exists()), (1, before, False), seen)

        # The same with a key on this computer that never got to GitHub.
        self.github(**{**NOTHING, 'breaks_at': 'PUT'})
        self.by_hand('yes')
        before = self.github(**{**NOTHING, **others, **in_use})
        code, seen = self.by_hand('yes')
        self.assertEqual((code, self.github()), (1, before), seen)
        before = self.github(**{**NOTHING, **others})
        code, seen = self.by_hand('no')
        self.assertEqual((code, self.github()), (1, before), seen)
        self.assertIn('A key lies there already', seen)

    def test_a_key_made_for_a_check_never_becomes_the_real_one(self):
        shutil.copytree(self.key, self.folder)
        code, seen = self.by_hand('yes')
        self.assertEqual((code, self.github()), (1, NOTHING), seen)

    def test_the_key_stays_here_while_others_than_main_could_use_it(self):
        for others in (['branch main', 'branch feature/*'], ['tag main']):
            self.github(closed=CLOSED, who_may=others)
            code, seen = self.by_hand('yes')
            self.assertEqual((code, self.github()['secrets']), (1, {}), seen)
            self.assertIn('Others than main could use the key', seen)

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
        whole = {'WABI_ANDROID_KEY': key, 'WABI_ANDROID_KEY_PASSWORD': password, 'WABI_ANDROID_CERT_SHA256': print_}
        for got_lost in whole:
            build = self.sign(**{**whole, got_lost: ''})
            self.assertEqual(build.returncode, 1, got_lost)
            self.assertIn('GitHub has only a part', build.stdout)
        self.assertEqual(self.sign(WABI_ANDROID_KEY=key, WABI_ANDROID_KEY_PASSWORD=password, WABI_ANDROID_CERT_SHA256='ef' * 32).returncode, 1)

    def test_only_the_job_that_publishes_main_ever_sees_the_key(self):
        seeing = []
        for path in sorted(WORKFLOWS.glob('*.yml')):
            jobs = path.read_text().split('\njobs:\n')[-1]
            seeing += [(path.name, job) for job in re.split(r'(?m)^(?=  [\w-]+:\s*$)', jobs) if 'secrets.WABI_ANDROID_KEY' in job]
        self.assertEqual([name for name, _ in seeing], ['mobile-native-build.yml'])
        self.assertIn("\n    if: github.ref == 'refs/heads/main'", seeing[0][1])
        self.assertIn('\n    environment: android-signing\n', seeing[0][1])

    def test_a_change_of_these_scripts_is_tried_with_a_real_app(self):
        push, pull_request = (WORKFLOWS / 'mobile-native-build.yml').read_text().split('\njobs:\n')[0].split('\n  pull_request:\n')
        for start in (push, pull_request):
            for script in (MAKE, SIGN):
                self.assertIn(f"'scripts/{script.name}'", start)


if __name__ == '__main__':
    unittest.main()
