"""Every finding of the closed part of the authorization audit has an end.

`findings-closing.json` stands beside the first sweep's `findings.json`, which is
never rewritten. This fails when a finding has no end, when an end has nothing to
show for it, or when a test it names is gone.
"""
import json
import pathlib
import re
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
RESULTS = ROOT / "docs/audits/evidence/2026-12-authz/results"
REPORT = ROOT / "docs/audits/2026-12-24-audit-closing.md"
LABELS = {"confirmed", "owner-question", "unverified", "inaccurate"}
# "taken-out": the part of Wabi it was about is gone, so no test can hold it.
ENDS = {"closed", "repaired", "rule", "waits-for-owner", "never-true", "taken-out"}


def places_of_tests():
    """Every test function, by its file's name."""
    found = {}
    for folder in ("core", "crates", "src-tauri/src", "scripts/tests"):
        for path in (ROOT / folder).rglob("*"):
            if path.suffix in (".rs", ".py") and "target" not in path.parts:
                names = re.findall(r"(?:fn|def) (\w+)\(", path.read_text(encoding="utf-8"))
                found.setdefault(path.name, set()).update(names)
    return found


class FindingsClosing(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.closing = json.loads((RESULTS / "findings-closing.json").read_text())
        cls.rows = cls.closing["findings"]
        cls.ends = {row["id"]: row for row in cls.rows}

    def test_every_finding_has_one_end(self):
        first = json.loads((RESULTS / "findings.json").read_text())
        wanted = {finding["id"] for finding in first if finding["status"] in LABELS}
        wanted |= {f"uncertain:{row['entry']}" for row in json.loads((RESULTS / "uncertain.json").read_text())["uncertain"]
                   if row["resolution"] == "OWNER_DECISION"}
        self.assertEqual(wanted - set(self.ends), set(), "without an end")
        self.assertEqual(len(self.ends), len(self.rows), "a finding is listed twice")

    def test_every_end_has_something_to_show(self):
        tests = places_of_tests()
        for row in self.rows:
            with self.subTest(row["id"]):
                self.assertIn(row["end"], ENDS)
                self.assertTrue(row["proof"].strip())
                if row["end"] in ("closed", "repaired"):
                    self.assertTrue(row["test"], "no test holds it")
                    self.assertTrue(row["commit"], "no commit is named")
                if row["end"] == "taken-out":
                    self.assertTrue(row["commit"], "no commit is named")
                if row["end"] == "waits-for-owner":
                    self.assertTrue(row["question"].endswith("?"))
                    self.assertTrue(row["recommended"])
                for name in row["test"]:
                    file, function = name.split("::")
                    self.assertIn(function, tests.get(file, ()), f"{name} is gone")

    def test_the_report_has_every_row(self):
        report = REPORT.read_text()
        for name in self.ends:
            self.assertIn(f"| {name.removeprefix('uncertain:')} |", report)


if __name__ == "__main__":
    unittest.main()
