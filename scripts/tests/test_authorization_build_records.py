"""The records of the authorization build agree with each other.

round8-build-order.json is the record to build from. The task list, the
decisions file and the handover repeat parts of it by hand, because the
generator that first wrote them is not in the repository. These tests compare
the copies with the JSON and with each other. They look only at the documents:
they cannot show that a commit does what its record says.
"""
import json
import re
import unittest
from collections import Counter
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
PLANS = ROOT / "docs" / "plans"
ORDER = ROOT / "docs/audits/evidence/2026-12-authz/results/round8-build-order.json"
HANDOVER = PLANS / "2026-12-12-authorization-build-handover.md"
TASK_LIST = PLANS / "2026-12-12-authorization-build-task-list.md"
DECISIONS = PLANS / "2026-12-12-authorization-build-decisions.md"
PLAN = PLANS / "2026-12-08-authorization-adjudication.md"
REPORT = ROOT / "docs/audits/2026-12-authorization-adjudication.md"
PR_REVIEW = ROOT / "docs/audits/2026-12-13-pr-435-review.md"

UNREVIEWED = "NOT YET INDEPENDENTLY REVIEWED"


def read(path):
    return path.read_text(encoding="utf-8")


def section(text, start, end):
    """The part of a document from one heading up to another."""
    return text.split(start, 1)[1].split(end, 1)[0]


def cells(row):
    return [cell.strip().strip("*") for cell in row.strip().strip("|").split("|")]


class WithBuildOrder(unittest.TestCase):
    def setUp(self):
        self.order = json.loads(read(ORDER))
        self.queued = [task for entry in self.order["rounds"] for task in entry["ids"]]
        self.built = self.order["already_built"]
        self.held = self.order["held"]


class BuildOrderTest(WithBuildOrder):
    def test_no_built_or_held_task_is_still_queued(self):
        done = set(self.built) | set(self.held)
        self.assertEqual([task for task in self.queued if task in done], [])

    def test_each_queued_task_has_one_place_a_record_and_its_needs_before_it(self):
        self.assertEqual([task for task, n in Counter(self.queued).items() if n > 1], [])
        ready = set(self.built)
        for task in self.queued:
            self.assertIn(task, self.order["tasks"])
            for need in self.order["tasks"][task].get("depends_on") or []:
                self.assertIn(need, ready, f"{task} needs {need}, which is neither built nor queued earlier")
            ready.add(task)

    def test_a_built_entry_names_its_commit_itself(self):
        for task, text in self.built.items():
            self.assertNotIn("see below", text, task)
            if text.startswith("built"):
                self.assertRegex(text, r"\b[0-9a-f]{7}\b", task)


class DocumentsRepeatTheBuildOrderTest(WithBuildOrder):
    def test_the_counts_are_the_build_orders(self):
        built, queued, held = len(self.built), len(self.queued), len(self.held)
        handover = read(HANDOVER)
        self.assertIn(f"{built} tasks built, {queued} queued, {held} held", handover)
        self.assertIn(f"{queued} queued tasks in ", handover)
        self.assertIn(f"{queued} queued tasks, plus", handover)
        self.assertIn(f"**Held ({held} tasks).**", handover)
        for entry in self.order["rounds"]:
            row = next(line for line in handover.splitlines() if line.startswith(f"| {entry['name']}: "))
            self.assertEqual(cells(row)[1], str(len(entry["ids"])), entry["name"])

    def test_the_task_list_repeats_the_build_order(self):
        text = read(TASK_LIST)
        unreviewed = sum(UNREVIEWED in entry for entry in self.built.values())
        counts = next(line for line in text.splitlines() if line.startswith("Counts: "))
        self.assertIn(f"{len(self.built)} built", counts)
        self.assertIn(f"{len(self.queued)} queued, {len(self.held)} held", counts)
        self.assertEqual("not yet independently reviewed" in counts, unreviewed > 0)

        listed = re.findall(r"^- `([^`]+)`: .* \*\((.*)\)\*$", section(text, "\n## Built\n", "\n## Queued"), re.M)
        self.assertEqual(dict(listed), self.built)
        self.assertEqual(len(listed), len(self.built))
        for title, size, body in re.findall(r"^### (Build part [^(]+?) \((\d+) tasks?\b[^\n]*\n(.*?)(?=^##|\Z)", text, re.M | re.S):
            self.assertEqual(int(size), len(re.findall(r"^- `", body, re.M)), title)

        for entry in self.order["rounds"]:
            head = f"### Round {entry['name']}: {entry['title']} ({len(entry['ids'])} tasks)\n"
            self.assertIn(head, text)
            lines = re.findall(r"^(\d+)\. `([^`]+)`: ", text.split(head, 1)[1].split("\n#", 1)[0], re.M)
            self.assertEqual(lines, [(str(n), task) for n, task in enumerate(entry["ids"], 1)], entry["name"])

    def test_the_decisions_table_counts_the_stands_lines(self):
        def column(stands):
            for words, name in (
                ("Partly built", "Partly built"), ("Built", "Built"), ("Queued", "Queued"), ("Held", "Held"),
                ("Planned, not queued", "Planned, not queued"), ("Nothing to build", "Nothing to build"),
            ):
                if stands.startswith(words):
                    return name
            return "Other"

        table = section(read(HANDOVER), "| Topic | Decisions |", "\n\n").splitlines()
        names = cells("| Topic | Decisions |" + table[0])
        rows = {cells(row)[0]: dict(zip(names[1:], map(int, cells(row)[1:]))) for row in table[2:]}
        total = rows.pop("All")
        for name in names[1:]:
            self.assertEqual(sum(row[name] for row in rows.values()), total[name], name)

        topics = re.findall(r"^### ([^\n]+)\n(.*?)(?=^##)", read(DECISIONS), re.M | re.S)
        counted = {
            topic: Counter(column(line) for line in re.findall(r"^  - Stands: (.*)$", body, re.M))
            for topic, body in topics
        }
        for topic, row in rows.items():
            self.assertEqual({name: counted[topic][name] for name in names[2:]}, {name: row[name] for name in names[2:]}, topic)

    def test_the_handover_names_the_commits_nobody_has_reviewed(self):
        part = section(read(HANDOVER), "## 4. What is built", "## 5. ")
        for task, text in self.built.items():
            if UNREVIEWED in text:
                self.assertIn(re.search(r"\b[0-9a-f]{7}\b", text).group(), part, task)


class OpenQuestionsTest(unittest.TestCase):
    def setUp(self):
        self.labels = re.findall(
            r"^- \*\*(.+?)\.?\*\*", section(read(HANDOVER), "## 3. Questions still open", "### What the held"), re.M
        )

    def test_the_count_is_the_number_of_questions_listed(self):
        self.assertIn(f"- {len(self.labels)} questions are still open.", read(HANDOVER))
        self.assertEqual([label for label, n in Counter(self.labels).items() if n > 1], [])

    def test_no_answered_question_is_listed_as_open(self):
        answered = set(re.findall(r"^- ([A-Z]\d)(?: again)?[.:].*\*\*Answered", read(PLAN), re.M))
        self.assertTrue(answered)
        self.assertEqual(answered & {label.split(" ")[0] for label in self.labels}, set())


class ReportAndPlanTest(unittest.TestCase):
    def test_the_first_pass_tables_have_the_stated_number_of_rows(self):
        part = section(read(REPORT), "\n## What was wrong and what was fixed: the first pass", "\n## ")
        stated = int(re.search(r"The tables below have (\d+) rows", part).group(1))
        lines = [line for line in part.splitlines() if line.startswith("|")]
        tables = sum(bool(re.fullmatch(r"[-|: ]+", line)) for line in lines)
        self.assertEqual(len(lines) - 2 * tables, stated)

    def test_corrected_sentences_stay_corrected(self):
        for path in (REPORT, PLAN):
            for old in (
                "`7fd1833` to `7fd1833`", "non-admin outsider", "it waits for the owner's answer to N5",
                "The next task, `s1-node-removes-livekit-participants`", "wabi-server/src/lore.rs:270",
                "Nobody has reviewed these three commits",
            ):
                self.assertNotIn(old, read(path), path.name)

    def test_every_row_of_the_last_build_rounds_belongs_to_a_table(self):
        lines = read(REPORT).splitlines()
        start = next(n for n, line in enumerate(lines) if line.startswith("### Build round 8c8"))
        for n in range(start, len(lines)):
            if lines[n].startswith("|") and not lines[n - 1].startswith("|"):
                self.assertRegex(lines[n + 1], r"^\|[-|: ]+$", f"line {n + 1}: a row without a table head")

    def test_the_review_of_pull_request_435_says_it_was_merged(self):
        self.assertNotIn("The pull request is not merged.", read(PR_REVIEW))
        self.assertIn("1e2ad66", read(PR_REVIEW))


if __name__ == "__main__":
    unittest.main()
