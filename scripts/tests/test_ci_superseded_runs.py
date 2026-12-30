import pathlib
import re
import unittest

WORKFLOWS = sorted((pathlib.Path(__file__).resolve().parents[2] / '.github' / 'workflows').glob('*.yml'))


def top_level(text, key):
    """The lines under one top-level key of a workflow, without needing a YAML parser."""
    match = re.search(rf'^{key}:.*\n((?:[ #].*\n|\n)*)', text, re.M)
    return match.group(1) if match else ''


class SupersededRunsTest(unittest.TestCase):
    """GitHub gives this account 20 machines at a time. In December 2026 a quarter of all machine
    time went to pull request runs that a newer push had already replaced."""

    def setUp(self):
        self.all = {path.name: path.read_text() for path in WORKFLOWS}
        self.on_pull_request = {
            name: text for name, text in self.all.items()
            if re.search(r'^  pull_request:', top_level(text, 'on'), re.M)
        }
        self.assertGreater(len(self.on_pull_request), 10)

    def test_a_newer_push_stops_the_older_run_of_a_pull_request(self):
        for name, text in self.on_pull_request.items():
            with self.subTest(workflow=name):
                settings = top_level(text, 'concurrency')
                self.assertRegex(settings, r'cancel-in-progress: true')
                self.assertRegex(settings, r'group: .*github\.(event\.pull_request\.number|ref)\b')

    def test_no_two_workflows_stop_each_other(self):
        groups = {}
        for name, text in self.on_pull_request.items():
            group = re.search(r'group: (.*)', top_level(text, 'concurrency')).group(1)
            groups[name] = group.replace('${{ github.workflow }}', re.search(r'^name: (.*)', text, re.M).group(1))
        self.assertEqual(len(set(groups.values())), len(groups), groups)

    def test_the_full_checks_of_main_and_of_a_release_tag_are_never_stopped(self):
        # A group that main shares would also drop a waiting run, even without cancel-in-progress.
        for name in ('build.yml', 'ci.yml', 'codeql.yml', 'core-browser-smokes.yml', 'server-checks.yml'):
            with self.subTest(workflow=name):
                settings = top_level(self.all[name], 'concurrency')
                # Without a group nothing is stopped either: CodeQL no longer runs on pull requests.
                if settings:
                    self.assertIn('github.event.pull_request.number || github.run_id }}', settings)

    def test_a_called_workflow_does_not_stop_its_caller(self):
        # It goes by the caller's name and run, so with the usual group the two would share one.
        called = {name: text for name, text in self.all.items() if re.search(r'^  workflow_call:', top_level(text, 'on'), re.M)}
        self.assertIn('frontend-checks.yml', called)
        for name, text in called.items():
            self.assertEqual(top_level(text, 'concurrency'), '', name)


if __name__ == '__main__':
    unittest.main()
