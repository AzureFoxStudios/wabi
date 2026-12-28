"""Caddyfile.example is for a Caddy installed on the machine. What its page policy
lets the app do was tried in a browser (docs/plans/2026-12-23-small-gaps.md)."""

import re
import unittest

from front_door_files import ROOT


class CaddyfileExampleTest(unittest.TestCase):
    def setUp(self):
        self.text = (ROOT / 'Caddyfile.example').read_text()
        self.code = '\n'.join(l for l in self.text.splitlines() if not l.strip().startswith('#'))

    def test_no_analytics_script_and_only_what_call_sound_needs(self):
        policy = re.search(r'Content-Security-Policy "([^"]*)"', self.code).group(1)
        scripts = next(part.split() for part in policy.split(';') if part.split()[0] == 'script-src')
        self.assertIn("'wasm-unsafe-eval'", scripts)
        # STEP and IGES drawings needed it once (frontend/src/lib/cad/embindWithoutEval.ts).
        self.assertNotIn("'unsafe-eval'", self.text)


if __name__ == '__main__':
    unittest.main()
