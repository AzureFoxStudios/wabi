"""POLICY_SYSTEM.md lists every rule of the server, as the server does.

The example answer of the route (compared with a real server by
server_rules_contract.rs) says which rules there are, what a new server starts
with, who may change each one and where. The settings and the functions that
are asked come from the route's own source.
"""
import json
import pathlib
import re
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
SERVER = ROOT / "core/crates/wabi-server"
DOC = ROOT / "docs/architecture/POLICY_SYSTEM.md"
ANSWER = json.loads((SERVER / "tests/fixtures/server_rules_fresh.json").read_text(encoding="utf-8"))
SOURCE = (SERVER / "src/api/server_rules.rs").read_text(encoding="utf-8").partition("#[cfg(test)]")[0]
WHO = {"owner": "the owner", "owner_admins": "the owner and admins"}


def section():
    text = DOC.read_text(encoding="utf-8")
    _, found, rest = text.partition("\n## Rules overview\n")
    assert found, "POLICY_SYSTEM.md has no section 'Rules overview'"
    return rest.partition("\n## ")[0]


def table(heading):
    """The rows of the one table with this first column."""
    lines = section().splitlines()
    start = next(n for n, line in enumerate(lines) if line.startswith(f"| {heading} |"))
    rows = []
    for line in lines[start + 2:]:
        if not line.startswith("|"):
            break
        rows.append([cell.strip() for cell in line.strip("|").split("|")])
    return rows


class RulesOverviewDocs(unittest.TestCase):
    def test_the_table_is_the_list_the_server_sends(self):
        sent = [(f"`{r['id']}`", f"`{r['default']}`", WHO[r["whoMayChange"]], "none yet" if r["home"] == "none" else f"`{r['home']}`")
                for r in ANSWER["rules"]]
        written = [(rule, default, who, home) for rule, default, _, _, who, home in table("Rule")]
        self.assertEqual(written, sent)

    def test_each_setting_and_function_is_in_the_source(self):
        for rule, _, setting, asked, _, _ in table("Rule"):
            with self.subTest(rule=rule):
                self.assertIn(setting.strip("`"), SOURCE)
                self.assertRegex(SOURCE, r"\b" + re.escape(asked.strip("`")) + r"\(")

    def test_what_is_not_a_rule_is_listed_with_its_reason(self):
        written = {(name, reason.strip("`")) for reason, _, names in table("Reason") for name in re.findall(r"`([a-z_]+)`", names)}
        self.assertEqual(written, {(e["id"], e["reason"]) for e in ANSWER["elsewhere"]})

    def test_every_code_beside_a_value_is_explained(self):
        text = section()
        for code in [*ANSWER["blockedByCodes"], "ok", "malformed", "unreadable"]:
            self.assertIn(f"`{code}`", text)

    def test_a_rule_still_to_come_and_one_built_per_bot_are_named(self):
        text = section()
        for task in ["q32-g2-bot-sponsor-store-and-routes", "q45-tunnel-closed-by-default-with-a-local-switch"]:
            self.assertIn(task, text)

    def test_the_old_sentence_about_sign_up_is_gone(self):
        self.assertNotIn("fall back to default admission", " ".join(DOC.read_text(encoding="utf-8").split()))


if __name__ == "__main__":
    unittest.main()
