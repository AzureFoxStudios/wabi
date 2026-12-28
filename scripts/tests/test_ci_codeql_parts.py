import os
import pathlib
import re
import subprocess
import tomllib
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
WORKFLOW = (ROOT / '.github' / 'workflows' / 'codeql.yml').read_text()
LEFT_OUT = [block.split() for block in re.findall(r'^ +leave-out: >-\n((?: {12}\S+\n)+)', WORKFLOW, re.M)]


def tracked(pattern):
    return subprocess.run(['git', 'ls-files', pattern], cwd=ROOT, capture_output=True, text=True, check=True).stdout.split()


def parts(path):
    """The parts of the Rust scan that see this file or folder."""
    return [number for number, folders in enumerate(LEFT_OUT) if not any(f'{path}/'.startswith(f'{folder}/') for folder in folders)]


class CodeqlPartsTest(unittest.TestCase):
    """Three machines share the scan of the Rust code. If each left a folder to the others, nobody
    would scan it, and nobody would notice."""

    def test_every_rust_file_is_scanned(self):
        self.assertEqual(len(LEFT_OUT), 3)
        self.assertEqual([path for path in tracked('*.rs') if not parts(path)], [])

    def test_one_part_scans_a_project_together_with_the_code_it_uses(self):
        for manifest in tracked('*Cargo.toml'):
            settings = tomllib.loads((ROOT / manifest).read_text())
            folder = os.path.dirname(manifest)
            uses = [os.path.join(folder, path) for path in settings.get('workspace', {}).get('members', [])]
            uses += [os.path.normpath(os.path.join(folder, path)) for path in re.findall(r'\{[^}]*\bpath = "([^"]+)"', (ROOT / manifest).read_text())]
            uses = [path for path in uses if (ROOT / path / 'Cargo.toml').exists()]
            with self.subTest(project=manifest):
                self.assertEqual(len({tuple(parts(path)) for path in uses + ([folder] if folder else [])}), 1)
                self.assertEqual(len(parts(folder or uses[0])), 1)

    def test_no_part_replaces_the_findings_of_another(self):
        # GitHub keeps one result per category, the newest.
        categories = re.findall(r'^          category: (/language:rust\S*)$', WORKFLOW, re.M)
        self.assertEqual(len({'/language:rust', *categories}), len(LEFT_OUT))
        self.assertIn("category: ${{ matrix.category || format('/language:{0}', matrix.language) }}\n", WORKFLOW)

    def test_the_folders_reach_the_scanner(self):
        # They are added to the end of the settings, so the list has to be the last thing there.
        settings = (ROOT / '.github' / 'codeql' / 'codeql-config.yml').read_text()
        self.assertRegex(settings, r'\npaths-ignore:\n(  - \S+\n)+\Z')
        self.assertLess(WORKFLOW.index("${{ matrix.leave-out }} >> .github/codeql/codeql-config.yml"), WORKFLOW.index('codeql-action/init@'))


if __name__ == '__main__':
    unittest.main()
