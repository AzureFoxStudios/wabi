"""Runs the step of build.yml that publishes the development builds, with a stand-in for GitHub."""
import json
import os
import pathlib
import re
import shutil
import subprocess
import tempfile
import textwrap
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
BUILD = (ROOT / '.github' / 'workflows' / 'build.yml').read_text()
STEP = textwrap.dedent(re.search(r'\n      - name: Publish the development update\n.*?\n        run: \|\n((?: {10}.*\n|\n)+)', BUILD, re.S).group(1))

# `gh release ... dev`, with a folder as the release. It refuses what the real one refuses, and
# writes down every call that changes something.
GH = r'''#!/usr/bin/env python3
import json, os, pathlib, shutil, sys
release, (area, verb, tag, *rest) = pathlib.Path(os.environ['RELEASE']), sys.argv[1:]
assert (area, tag) == ('release', 'dev'), sys.argv
def log(*words):
    with open(os.environ['CALLS'], 'a') as calls: print(verb, *words, file=calls)
def refuse(why):
    sys.exit(f'gh: {why}')
if verb == 'create':
    if release.exists(): refuse('a release with this tag exists already')
    release.mkdir(); log()
elif not release.exists(): refuse('release not found')
elif verb == 'view':
    if '--jq' in rest:
        assert rest == ['--json', 'assets', '--jq', '.assets[].name'], rest
        if os.environ.get('NO_LIST'): refuse('HTTP 502')
        for file in sorted(release.iterdir()): print(file.name)
elif verb == 'upload':
    files = [pathlib.Path(word) for word in rest if word != '--clobber']
    assert files, 'nothing to upload'
    for file in files:
        if file.name == os.environ.get('BREAKS_OFF_AT'):
            (release / file.name).write_text('')
            refuse('HTTP 502')
        if (release / file.name).exists() and '--clobber' not in rest: refuse(f'{file.name} is there already')
        shutil.copyfile(file, release / file.name)
    log(*sorted(file.name for file in files))
elif verb == 'delete-asset':
    assert '--yes' in rest, 'it would ask, and nobody is there to answer'
    if not (release / rest[0]).exists(): refuse(f'no asset {rest[0]}')
    (release / rest[0]).unlink(); log(rest[0])
else: refuse(f'the stand-in does not know {sys.argv}')
'''

MAC = 'Wabi.app.tar.gz'
APK = 'Wabi-android-arm64-debug.apk'


def version(run):
    major, minor, _ = json.loads((ROOT / 'src-tauri' / 'tauri.conf.json').read_text())['version'].split('.')
    return f'{major}.{minor}.{run}'


def installers(run):
    """{part of build-tauri: {file: signed}} as main uploads them; the disk image is never signed."""
    name = version(run)
    return {
        'linux': {f'deb/Wabi_{name}_amd64.deb': True, f'rpm/Wabi-{name}-1.x86_64.rpm': True, f'appimage/Wabi_{name}_amd64.AppImage': True},
        'windows': {f'nsis/Wabi_{name}_x64-setup.exe': True, f'msi/Wabi_{name}_x64_en-US.msi': True},
        'macos': {f'macos/{MAC}': True, f'dmg/Wabi_{name}_universal.dmg': False},
    }


def names_that_stay(run):
    """{name in every build: the installer of this run it is}, for pages that link straight to the file."""
    linux, windows = ([name.split('/')[1] for name in installers(run)[part]] for part in ('linux', 'windows'))
    return {'Wabi-linux.deb': linux[0], 'Wabi-linux.rpm': linux[1], 'Wabi-windows-setup.exe': windows[0]}


class DevChannelTest(unittest.TestCase):
    """People who test Wabi get their builds from the release called `dev`. In December 2026 GitHub had
    no Mac for 7 of 34 builds of main, and each time Linux and Windows got nothing new either."""

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.top = pathlib.Path(folder.name)
        self.release, self.calls = self.top / 'release', self.top / 'calls'
        (self.top / 'tools').mkdir()
        (self.top / 'tools' / 'gh').write_text(GH)
        (self.top / 'tools' / 'gh').chmod(0o755)

    def publish(self, run, parts=('linux', 'windows', 'macos'), signed=True, **settings):
        """The step for this run of main, for which only these parts of build-tauri were finished."""
        checkout = pathlib.Path(tempfile.mkdtemp(dir=self.top))
        (checkout / 'scripts').symlink_to(ROOT / 'scripts')
        for part in parts:
            for name, has_signature in installers(run)[part].items():
                file = checkout / 'artifacts' / f'wabi-desktop-{part}' / name
                file.parent.mkdir(parents=True, exist_ok=True)
                file.write_text(f'{file.name} of run {run}')
                if signed and has_signature:
                    file.with_name(f'{file.name}.sig').write_text(f'signature of run {run}')
        (checkout / 'step.sh').write_text(STEP)
        self.calls.write_text('')
        # The way GitHub runs a step.
        return subprocess.run(['bash', '-e', 'step.sh'], cwd=checkout, capture_output=True, text=True, timeout=60, env={
            **os.environ, 'PATH': f"{self.top / 'tools'}:{os.environ['PATH']}", 'RELEASE': str(self.release), 'CALLS': str(self.calls),
            'GITHUB_RUN_NUMBER': str(run), 'GITHUB_SHA': 'a' * 40, 'GH_REPO': 'someone/wabi', **settings})

    def published(self):
        """{file of the release: the run it is from}, without the list for the updater."""
        return {file.name: int(file.read_text().rsplit(' ', 1)[1]) for file in self.release.iterdir() if file.name != 'latest.json'}

    def updates(self):
        """The version the updater is told, and {system: file} it is sent to."""
        told = json.loads((self.release / 'latest.json').read_text())
        return told['version'], {system: entry['url'].rsplit('/', 1)[1] for system, entry in told['platforms'].items()}

    def assertPublished(self, done, run, mac):
        self.assertEqual((done.returncode, done.stderr), (0, ''))
        files = [name.split('/')[1] for part in ('linux', 'windows') for name in installers(run)[part]]
        self.assertEqual(self.published(), {**dict.fromkeys([*files, *names_that_stay(run)], run), MAC: mac, APK: 1})
        for name, installer in names_that_stay(run).items():
            self.assertEqual((self.release / name).read_text(), f'{installer} of run {run}')
        told, systems = self.updates()
        self.assertEqual(told, version(run))
        self.assertEqual(set(systems.values()) & set(names_that_stay(run)), set())
        self.assertEqual({'linux-x86_64', 'windows-x86_64'} - set(systems), set())
        # An old file under a new version: the app on a Mac would install it again and again.
        self.assertEqual({file for system, file in systems.items() if system.startswith('darwin')}, {MAC} if mac == run else set())

    def assertNothingChanged(self, done, why):
        self.assertEqual((done.returncode, self.calls.read_text()), (0, ''), done.stderr)
        self.assertRegex(done.stdout, f'(?m)^::notice::.*{why}.*unchanged')

    def first_release(self, run=10):
        self.publish(run)
        (self.release / APK).write_text('the phone app, of run 1')

    def test_the_first_build_ever_makes_the_release(self):
        done = self.publish(10)
        (self.release / APK).write_text('the phone app, of run 1')
        self.assertPublished(done, 10, mac=10)

    def test_with_all_three_systems_everything_is_replaced(self):
        self.first_release()
        self.assertPublished(self.publish(11), 11, mac=11)
        # The list comes after the files it names, and the old files go last.
        order = [line.split() for line in self.calls.read_text().splitlines()]
        self.assertEqual([call[0] for call in order], ['upload', 'upload', *['delete-asset'] * 5])
        self.assertEqual(order[1], ['upload', 'latest.json'])

    def test_without_a_mac_linux_and_windows_come_out_and_the_old_mac_file_stays(self):
        self.first_release()
        self.assertPublished(self.publish(11, ['linux', 'windows']), 11, mac=10)
        # Also a second time, and a Mac that turns up again takes over.
        self.assertPublished(self.publish(12, ['linux', 'windows']), 12, mac=10)
        self.assertPublished(self.publish(13), 13, mac=13)

    def test_without_linux_or_windows_nothing_comes_out(self):
        self.first_release()
        for missing in ('linux', 'windows'):
            with self.subTest(missing=missing):
                self.assertNothingChanged(self.publish(11, [part for part in installers(11) if part != missing]), missing)
        self.assertNothingChanged(self.publish(11, []), 'linux')
        self.assertNothingChanged(self.publish(11, signed=False), 'linux')

    def test_a_run_that_waited_for_its_mac_does_not_replace_a_newer_one(self):
        self.first_release(9)
        self.assertPublished(self.publish(11, ['linux', 'windows']), 11, mac=9)
        self.assertNothingChanged(self.publish(10), version(11))

    def test_a_run_started_again_adds_its_mac(self):
        self.first_release()
        self.publish(11, ['linux', 'windows'])
        self.assertPublished(self.publish(11), 11, mac=11)

    def test_an_upload_that_broke_off_does_not_stop_the_next_build(self):
        # GitHub keeps an empty file of that name then.
        for file in ('latest.json', installers(11)['windows'].popitem()[0].split('/')[1]):
            with self.subTest(file=file):
                self.first_release()
                self.assertNotEqual(self.publish(11, BREAKS_OFF_AT=file).returncode, 0)
                self.assertEqual((self.release / file).read_text(), '')
                # An older run that comes late is still an older one.
                self.assertNothingChanged(self.publish(10), version(11))
                self.assertPublished(self.publish(12), 12, mac=12)
                shutil.rmtree(self.release)

    def test_runs_that_come_together_all_get_their_turn(self):
        # GitHub's own rule lets one wait and cancels the one before it, which may be the newer build.
        group = re.search(r'group: wabi-dev-channel\n((?: {6}.*\n)+)', BUILD).group(1)
        self.assertIn('      cancel-in-progress: false\n', group)
        self.assertIn('      queue: max\n', group)

    def test_when_github_does_not_say_what_is_published_the_step_fails(self):
        self.first_release()
        done = self.publish(11, NO_LIST='1')
        self.assertNotEqual(done.returncode, 0)
        self.assertEqual(self.calls.read_text(), '')


def starts(name, ref, event, build='success', stopped=False):
    """Whether GitHub starts this job of build.yml after build-tauri ended like that. A condition that
    does not ask how things went gets an unwritten `success()` from GitHub."""
    condition = re.search(rf'\n  {name}:\n(?:    .*\n)*?    if: (.*)\n', BUILD).group(1)
    values = {'github.ref': repr(ref), 'github.event_name': repr(event), '!cancelled()': str(not stopped), '&&': 'and', '||': 'or'}
    code = re.sub('|'.join(map(re.escape, values)), lambda found: values[found[0]], condition)
    fine = build == 'success' or 'cancelled()' in condition
    return fine and eval(code, {'startsWith': str.startswith})


class WhoPublishesTest(unittest.TestCase):
    def test_the_development_builds_do_not_wait_for_a_mac_and_a_release_does(self):
        # GitHub ends the part of a missing Mac as cancelled. build-tauri as a whole is then cancelled or failed.
        for build in ('cancelled', 'failure'):
            self.assertTrue(starts('dev-channel', 'refs/heads/main', 'push', build))
            self.assertFalse(starts('release', 'refs/tags/v0.9.0', 'push', build))
        self.assertTrue(starts('release', 'refs/tags/v0.9.0', 'push'))
        self.assertFalse(starts('dev-channel', 'refs/heads/main', 'push', 'cancelled', stopped=True), 'somebody stopped the run')

    def test_a_system_hands_in_its_files_last(self):
        # What is there gets published, so no check may come after the upload and fail.
        job = re.search(r'\n  build-tauri:\n(.*?)\n  [\w-]+:\n', BUILD, re.S).group(1)
        steps = re.findall(r'^      - (?:name: )?(.*)', job, re.M)
        uploads = [step for step in steps if step.startswith('Upload desktop installers')]
        self.assertEqual((len(uploads), uploads), (3, steps[-3:]))

    def test_nothing_else_publishes(self):
        for ref, event in (('refs/pull/1/merge', 'pull_request'), ('refs/heads/main', 'workflow_dispatch'), ('refs/tags/v0.9.0', 'push')):
            self.assertFalse(starts('dev-channel', ref, event), (ref, event))
        for ref, event in (('refs/pull/1/merge', 'pull_request'), ('refs/heads/main', 'push'), ('refs/tags/v0.9.0', 'workflow_dispatch')):
            self.assertFalse(starts('release', ref, event), (ref, event))


if __name__ == '__main__':
    unittest.main()
