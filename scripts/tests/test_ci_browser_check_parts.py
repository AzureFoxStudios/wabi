import pathlib
import re
import subprocess
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
WORKFLOW = (ROOT / '.github' / 'workflows' / 'core-browser-smokes.yml').read_text()

PARTS = """
import assert from 'node:assert/strict';
import { LONG, partOf, seconds } from './frontend/scripts/browser-check-part.mjs';
const names = [...Array.from({ length: 70 }, (_, index) => `check-${index}`), ...Object.keys(LONG)].sort();
for (const parts of [1, 2, 3, 4, 7, 100]) {
	const all = [];
	for (let part = 1; part <= parts; part++) all.push(...partOf(names, `${part}/${parts}`));
	assert.deepEqual(all.sort(), [...names].sort(), `${parts} parts`);
}
const loads = [1, 2, 3, 4].map(part => partOf(names, `${part}/4`).reduce((sum, name) => sum + seconds(name), 0));
assert.ok(Math.max(...loads) - Math.min(...loads) <= 50, `uneven parts: ${loads}`);
for (const wrong of ['0/4', '5/4', '1/0', '4', '', undefined, 'a/b', '1/4/2']) assert.equal(partOf(names, wrong), null, wrong);
"""


class BrowserCheckPartsTest(unittest.TestCase):
    """One machine needed 26 to 34 minutes for these checks, so several share them. A check that
    falls between two parts would be missed without anybody noticing."""

    def test_the_parts_together_hold_every_check_once(self):
        done = subprocess.run(['node', '--input-type=module', '-e', PARTS], cwd=ROOT, capture_output=True, text=True, timeout=60)
        self.assertEqual(done.returncode, 0, done.stderr)

    def test_the_workflow_starts_every_part(self):
        parts = [int(part) for part in re.search(r'^        part: \[(.*)\]$', WORKFLOW, re.M).group(1).split(',')]
        self.assertEqual(parts, list(range(1, len(parts) + 1)))
        self.assertIn('run-browser-checks.mjs --jobs 2 --part ${{ matrix.part }}/${{ strategy.job-total }}\n', WORKFLOW)

    def test_the_app_and_the_server_are_built_once_and_from_one_commit(self):
        self.assertEqual(len(re.findall(r'^ +run: cargo build --locked -p wabi-server\b', WORKFLOW, re.M)), 1)
        self.assertEqual(WORKFLOW.count('    needs: server\n'), 2)
        self.assertEqual(WORKFLOW.count('WABI_SOURCE_REVISION: ${{ github.sha }}'), 3)


if __name__ == '__main__':
    unittest.main()
