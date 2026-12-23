"""The desktop app and the server agree on the restore sign-out marker.

The desktop app writes the file the server reads, but shares no code with it. This
compares the two source texts, not a built app with a built server.
"""

import pathlib
import re
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
SERVER = (ROOT / 'core/crates/wabi-server/src/instance_archive/mod.rs').read_text()
DESKTOP = (ROOT / 'src-tauri/src/hosting/archive.rs').read_text()


def text_of(source: str, name: str) -> str:
    found = re.findall(rf'^(?:pub )?const {name}: &str = "([^"]*)";', source, re.M)
    if len(found) != 1:
        raise AssertionError(f'{name} is declared {len(found)} times')
    return found[0]


class SignOutMarkerFormatTest(unittest.TestCase):
    def test_name_and_time_line_are_the_same(self):
        self.assertEqual(text_of(DESKTOP, 'SIGN_OUT_MARKER'), text_of(SERVER, 'RESTORE_SIGN_OUT_MARKER'))
        self.assertEqual(text_of(DESKTOP, 'SIGN_OUT_TIME_PREFIX'), text_of(SERVER, 'RESTORE_SIGN_OUT_TIME_PREFIX'))

    def test_first_line_and_plausible_times_are_the_same(self):
        for source in (SERVER, DESKTOP):
            self.assertIn('"sign everyone out at the next start\\n"', source)
            self.assertIn('RangeInclusive<u64> = 1_577_836_800..=4_102_444_800;', source)


if __name__ == '__main__':
    unittest.main()
