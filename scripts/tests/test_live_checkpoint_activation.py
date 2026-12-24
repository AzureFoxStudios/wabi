"""A restored live checkpoint is never served with the checkpoint's sign-in key.

Such a copy keeps the key it was made with, because the verification compares the two
(owner's answer 42: a restore signs everyone out). No command turns it into a serving
server today. A command that does must first write a new sign-in key AND leave the
sign-out marker: a new key alone signs nobody out where the server takes its key from
the environment.

Lifting the guard needs its file name, so every source file that knows the name is
listed here with what it does. A new one fails this test until it is read.
"""

import pathlib
import re
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
SERVER = 'core/crates/wabi-server/src'
NAMES = re.compile(r'live-checkpoint-v1|LIVE_CHECKPOINT_MARKER|\bLIVE_MARKER\b')
KNOWN = {
    'core/crates/wabidb/src/engine/mod.rs': 'declares it; the engine refuses local commits while it exists',
    f'{SERVER}/state.rs': 'refuses to start or publish from such a tree',
    f'{SERVER}/instance_archive/mod.rs': 'refuses the stopped-move activation',
    f'{SERVER}/instance_archive/live.rs': 'writes it at restore, and leaves it out of an export',
    f'{SERVER}/instance_archive/verify.rs': 'reads it while verifying an inactive copy',
    'scripts/geographic-acceptance/stopped-tree-audit.py': 'compares it between two stopped copies',
}
SOURCES = ('core', 'crates', 'src-tauri/src', 'scripts', 'relay-node', 'helpers', 'wabi-serve')
KINDS = {'.rs', '.sh', '.py', '.mjs', '.js', '.ps1', '.bat'}


def is_test(path: pathlib.Path) -> bool:
    return 'tests' in path.parts or path.name == 'tests.rs' or '.test.' in path.name


def sources():
    for top in SOURCES:
        root = ROOT / top
        for path in [root] if root.is_file() else root.rglob('*'):
            relative = path.relative_to(ROOT)
            if path.suffix in KINDS and path.is_file() and not is_test(relative) \
                    and not {'target', 'node_modules'} & set(relative.parts):
                yield relative.as_posix(), path.read_text(encoding='utf-8', errors='replace')


class LiveCheckpointActivationTest(unittest.TestCase):
    def test_every_file_that_knows_the_guard_is_read(self):
        found = {name for name, text in sources() if NAMES.search(text)}
        self.assertEqual(found, set(KNOWN), 'a path that lifts this guard must first call replace_signing_key and '
                         'write_sign_out_marker; read the file, then list it here')

    def test_none_of_them_removes_it(self):
        for name in KNOWN:
            text = (ROOT / name).read_text(encoding='utf-8').split('\n#[cfg(test)]\nmod tests')[0]
            for match in re.finditer(r'(remove_file|rename|unlink)\s*\(([^;]*)', text):
                self.assertIsNone(NAMES.search(match.group(2)), f'{name} lifts the guard: {match.group(0)}')
            # Also through a variable, within the function that names the guard.
            for named in re.finditer(r'let (?:mut )?(\w+) = [^;]*;', text):
                if NAMES.search(named.group(0)):
                    rest = re.split(r'\n(?:    )?(?:pub(?:\([^)]*\))? )?(?:async )?fn ', text[named.end():])[0]
                    self.assertNotRegex(rest, rf'(remove_file|rename)\s*\(\s*&?{named.group(1)}\b', name)

    def test_the_start_refusal_names_the_old_key(self):
        text = (ROOT / SERVER / 'state.rs').read_text(encoding='utf-8')
        guard = text[text.index('fn ensure_authority_not_fenced'):]
        guard = guard[:guard.index('\n}\n')]
        self.assertIn('live-checkpoint-v1', guard)
        self.assertIn('old sign-in key', guard)


if __name__ == '__main__':
    unittest.main()
