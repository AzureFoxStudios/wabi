"""Which workflows a pull request starts, by the files it changes."""
import json
import pathlib
import re
import subprocess
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
WORKFLOWS = ROOT / '.github' / 'workflows'
HEAVY = ('build.yml', 'server-checks.yml')
PAGE = ('frontend/src/lib/calendar.ts', 'frontend/static/icon.svg', 'frontend/scripts/calendar-browser-smoke.mjs',
        'frontend/test/setup.ts', 'changes/next/calendar.md', 'docs/VISION.md')


def trigger(name, event):
    """The lines below one event under `on:`, or None when the workflow does not start for it."""
    on = re.search(r'^on:\n((?: .*\n)+)', (WORKFLOWS / name).read_text(), re.M).group(1)
    found = re.search(rf'^  {event}:\n((?:    .*\n)*)', on, re.M)
    return found and found.group(1)


def patterns(name, event):
    """What stands under `paths`, or None: then every file starts the workflow."""
    found = re.search(r'^    paths:\n((?:      .*\n)+)', trigger(name, event), re.M)
    return found and re.findall(r"^      - '(.*)'$", found.group(1), re.M)


def fits(pattern, file):
    return pattern in ('**', file) or pattern.endswith('/**') and file.startswith(pattern[:-2])


def starts(name, *files):
    """GitHub's rule: the last pattern that fits a file decides about it, and one file is enough."""
    if trigger(name, 'pull_request') is None:
        return False
    listed = patterns(name, 'pull_request')
    if listed is None:
        return True
    decided = [[pattern for pattern in listed if fits(pattern.removeprefix('!'), file)][-1:] for file in files]
    return any(last and not last[0].startswith('!') for last in decided)


class PageOnlyTest(unittest.TestCase):
    """A pull request that only touches the page has nothing to show the server's tests and the
    installers. They held 20 machines while up to 60 other jobs stood in line."""

    def test_the_page_alone_starts_none_of_the_heavy_jobs(self):
        for name in (*HEAVY, 'mobile-native-build.yml'):
            self.assertFalse(starts(name, *PAGE), name)

    def test_the_page_starts_its_own_checks(self):
        for file in PAGE:
            self.assertTrue(starts('ci.yml', file), file)
            self.assertEqual(starts('core-browser-smokes.yml', file), file.startswith('frontend/'), file)

    def test_every_other_file_starts_them_also_next_to_the_page(self):
        for file in ('core/crates/wabi-server/src/main.rs', 'src-tauri/src/lib.rs', 'Cargo.lock', 'shared/changeNotes.ts', 'scripts/changes.mjs',
                     'frontend/package.json', 'frontend/vite.config.ts', '.github/workflows/ci.yml', 'README.md', 'a-folder-of-tomorrow/x.txt',
                     # These only begin like a folder of the page.
                     'frontend/src-tauri/x.rs', 'frontend/static.json', 'changes.md', 'docs.md'):
            for name in HEAVY:
                self.assertTrue(starts(name, file), (name, file))
                self.assertTrue(starts(name, *PAGE, file), (name, file))
        self.assertTrue(starts('mobile-native-build.yml', *PAGE, 'src-tauri/src/lib.rs'))

    def test_a_file_of_the_page_that_one_of_their_jobs_reads_starts_them_too(self):
        # The server puts the community's name into the page, and its tests look for the places: app.html.
        read = {'frontend/src/app.html'}
        folders = r'(?:docs|changes|frontend/(?:src|static|scripts|test))'
        rust = subprocess.run(['git', 'ls-files', '*.rs'], cwd=ROOT, capture_output=True, text=True, check=True).stdout.split()
        for path in rust:
            read.update(re.findall(rf'"(?:\.\./)+({folders}/[^"]+)"', (ROOT / path).read_text()))
        read.update(re.findall(rf'^COPY ({folders}/\S+) ', (ROOT / 'core/crates/wabi-server/Dockerfile').read_text(), re.M))
        # Before Tauri builds the app it runs `cd frontend && bun run <script of package.json>`.
        # The server embeds the page of build:static, and its tests look for file names in it.
        tauri = json.loads((ROOT / 'src-tauri/tauri.conf.json').read_text())['build']['beforeBuildCommand'].split()[-1]
        scripts = json.loads((ROOT / 'frontend/package.json').read_text())['scripts']
        builds = {'frontend/' + scripts[command].split()[1] for command in (tauri, 'build:static')}
        waiting = ['frontend/vite.config.ts', 'frontend/svelte.config.js', *builds]
        while waiting:
            file = ROOT / waiting.pop()
            for name in re.findall(r"from '(\.\.?/[^']+)'", file.read_text()):
                found = next(path for end in ('', '.ts', '.js') if (path := pathlib.Path(f'{file.parent / name}{end}')).is_file())
                found = found.resolve().relative_to(ROOT).as_posix()
                # What the scripts take from the app itself (frontend/src) is the page.
                if found.startswith('frontend/scripts/') and found not in builds:
                    builds.add(found)
                    waiting.append(found)
        read |= builds
        # The search finds what was there when it was written.
        self.assertLessEqual({'docs/audits/authz-routes.json', 'frontend/scripts/fetch-openmoji.sh', 'frontend/scripts/build-tauri.mjs',
                              'frontend/scripts/on-demand-assets.mjs', 'frontend/scripts/first-visit-build.ts'}, read)
        for file in sorted(read):
            self.assertTrue((ROOT / file).is_file(), file)
            for name in HEAVY:
                self.assertTrue(starts(name, file), f'{name} does not start for {file}, which one of its jobs reads: add it to `paths`')

    def test_main_and_a_release_tag_still_run_everything(self):
        for name in (*HEAVY, 'ci.yml', 'codeql.yml', 'core-browser-smokes.yml'):
            self.assertRegex(trigger(name, 'push'), r'\bmain\b', name)
            self.assertIsNone(patterns(name, 'push'), name)
        # GitHub does not look at `paths` for a tag. Of these, build.yml is the one that starts for it.
        self.assertRegex(trigger('build.yml', 'push'), r"\n    tags:\n      - 'v\*'\n")

    def test_this_test_and_github_read_the_patterns_alike(self):
        # Everything, a folder, or one file. Anything finer needs more than `fits` knows.
        for name in (*HEAVY, 'mobile-native-build.yml', 'core-browser-smokes.yml'):
            for pattern in patterns(name, 'pull_request'):
                self.assertRegex(pattern, r'^(?:\*\*|!?[\w./-]+(?:/\*\*)?)$', name)


if __name__ == '__main__':
    unittest.main()
