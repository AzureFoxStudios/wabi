"""What keeps script of others out of the desktop app's own window.

Inside that window every saved server's sign-in can be read (the page has to use
them), so the content policy is the only lock (audit finding
gap-tauri-ipc-boundary#4, docs/SECURITY-MODEL.md).
"""
import json
import pathlib
import unittest

TAURI = pathlib.Path(__file__).resolve().parents[2] / "src-tauri"


def directives(policy):
    return {part.split()[0]: part.split()[1:] for part in policy.split(";") if part.strip()}


class DesktopContentPolicy(unittest.TestCase):
    def test_no_foreign_script(self):
        policy = directives(json.loads((TAURI / "tauri.conf.json").read_text())["app"]["security"]["csp"])
        self.assertEqual(sorted(policy["script-src"]), ["'self'", "'wasm-unsafe-eval'"])
        self.assertEqual(policy["default-src"], ["'self'"], "frames and objects fall back to this")
        for name in ("frame-src", "child-src", "object-src", "script-src-elem", "script-src-attr"):
            self.assertIn(policy.get(name, ["'self'"]), (["'self'"], ["'none'"]), name)

    def test_no_window_of_another_site_may_ask_for_native_commands(self):
        for file in sorted((TAURI / "capabilities").glob("*.json")):
            self.assertNotIn("remote", json.loads(file.read_text()), file.name)


if __name__ == "__main__":
    unittest.main()
