import json
import pathlib
import re
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
BUILD = (ROOT / '.github' / 'workflows' / 'build.yml').read_text()
CHOICE = re.compile(r"\$\{\{ github\.event_name ([!=]=) '([a-z_]+)' && '([^']*)' \|\| '([^']*)' \}\}")


def job(name):
    return re.search(rf'\n  {name}:\n(.*?)(?=\n  (?:#|[\w-]+:\n)|\Z)', BUILD, re.S).group(1)


def desktop_build(event):
    """The job as a run started by `event` sees it, with every choice between the two kinds made."""
    def choose(match):
        operator, wanted, yes, no = match.groups()
        return (yes or no) if (event == wanted) == (operator == '==') else no
    return CHOICE.sub(choose, job('build-tauri'))


def systems(event):
    """What each system is built with, by the name of its installers."""
    choice = re.search(r"include: \$\{\{ fromJSON\(github\.event_name == 'pull_request' && '(\[.*?\])' \|\| '(\[.*?\])'\) \}\}", BUILD, re.S)
    return {entry['artifact-platform']: entry['args'] for entry in json.loads(choice.group(1 if event == 'pull_request' else 2))}


class DesktopPullRequestTest(unittest.TestCase):
    """A pull request only has to show that the app builds, packages and passes its native checks.
    Until December 2026 each push built installers fit for release: 53 minutes on a Mac."""

    def test_main_release_tags_and_runs_by_hand_build_the_full_installers(self):
        for event in ('push', 'workflow_dispatch'):
            seen = desktop_build(event)
            self.assertIn('CARGO_PROFILE_RELEASE_OPT_LEVEL: 3\n', seen)
            self.assertEqual(systems(event), {'macos': '--target universal-apple-darwin', 'linux': '', 'windows': ''})
            self.assertNotIn('unoptimised\n', seen)
            self.assertNotRegex(seen, r'cargo test .*--release')

    def test_a_pull_request_does_not_optimise_and_its_installers_say_so(self):
        seen = desktop_build('pull_request')
        self.assertIn('CARGO_PROFILE_RELEASE_OPT_LEVEL: 0\n', seen)
        # No Mac: docs/deployment/BUILD-NATIVE.md, "Mac".
        self.assertEqual(systems('pull_request'), {'linux': '--bundles deb,appimage', 'windows': ''})
        names = re.findall(r'^          name: (.*)$', seen, re.M)
        self.assertEqual(names, [f'wabi-desktop-{system}-unoptimised' for system in ('linux', 'windows', 'macos')])
        # The same profile as the app, or every dependency is compiled twice.
        self.assertRegex(seen, r'cargo test --release --locked --manifest-path src-tauri/Cargo\.toml')
        # And the same version of macOS: Tauri takes it from the app's settings, or 10.13.
        settings = json.loads((ROOT / 'src-tauri' / 'tauri.conf.json').read_text())['bundle']
        oldest = settings.get('macOS', {}).get('minimumSystemVersion', '10.13')
        self.assertIn(f"MACOSX_DEPLOYMENT_TARGET: '{oldest}'\n", seen)

    def test_only_a_pull_request_packs_the_windows_installer_quickly(self):
        quick = re.findall(r'if \[\[ "\$GITHUB_EVENT_NAME" == pull_request \]\]; then\n(.*?)\n +fi\n', job('build-tauri'), re.S)
        self.assertEqual(len(quick), 1)
        self.assertIn('"compression":"zlib"', quick[0])
        self.assertEqual(BUILD.count('"compression"'), 1)

    def test_the_downloads_of_main_keep_their_folders(self):
        # A download starts below the folder that all its paths share. One path from the folder
        # of a pull request would put main's Mac installer three folders deeper.
        for event in ('push', 'workflow_dispatch'):
            lists = re.findall(r'\n          path: \|\n((?: {12}.*\n)+)', desktop_build(event))
            self.assertEqual(len(lists), 3)
            for paths in lists:
                self.assertEqual(len({path.split('/bundle/')[0] for path in paths.split()}), 1, paths)

    def test_only_a_push_can_publish(self):
        for name in ('release', 'dev-channel'):
            self.assertRegex(job(name), r"^    if: .* && github\.event_name == 'push'$|^    if: .* && github\.event_name == 'push'\n")

    def test_the_native_checks_run_on_every_system_and_before_the_packaging(self):
        steps = re.findall(r'^      - name: (.*)$', job('build-tauri'), re.M)
        self.assertLess(steps.index('Check native hosting and the packaged Authority'), steps.index('build Tauri'))
        self.assertIn('--lib -- hosting:: workspace_export\n', job('build-tauri'))


if __name__ == '__main__':
    unittest.main()
