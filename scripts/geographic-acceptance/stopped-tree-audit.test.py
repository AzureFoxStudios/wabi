"""Small synthetic fixtures; nothing here opens a real database."""
import fcntl
import importlib.util
import json
import os
from pathlib import Path
import selectors
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

SCRIPT = Path(__file__).with_name("stopped-tree-audit.py")
spec = importlib.util.spec_from_file_location("stopped_tree_audit", SCRIPT)
audit = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = audit
spec.loader.exec_module(audit)


class AuditTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="wabi-stopped-audit-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.left, self.right = self.root / "left", self.root / "right"
        for tree in (self.left, self.right):
            (tree / "wabidb").mkdir(parents=True)
            (tree / "uploads/empty").mkdir(parents=True)
            (tree / "unknown/empty").mkdir(parents=True)
            (tree / "wabidb/root_key").write_text("af" * 32)
            (tree / "jwt_secret").write_text("fixture-secret-not-for-output")
            (tree / "unknown/record").write_text("private-fixture-content")
            (tree / "uploads/file").write_bytes(b"fixture-file")
            (tree / audit.DATABASE).write_bytes(b"every row of the server")

    def run_audit(self, **options):
        return audit.compare(self.left, self.left / "uploads", self.right,
                             self.right / "uploads", **options)

    def refuses(self, reason, **options):
        with self.assertRaisesRegex(audit.Refused, "^" + reason + "$"):
            self.run_audit(**options)

    def test_whole_tree_includes_unknown_files_and_empty_directories(self):
        receipt = self.run_audit()
        self.assertEqual(receipt["result"], "PASS")
        self.assertFalse(receipt["fullInstanceReady"])
        self.assertFalse(receipt["databaseOpened"])
        (self.right / "unknown/record").write_text("different")
        self.assertEqual(self.run_audit()["changedEntries"], 1)
        (self.right / "unknown/empty").rmdir()
        self.assertEqual(self.run_audit()["leftOnlyEntries"], 1)
        text = json.dumps(self.run_audit())
        for private in (str(self.root), "jwt_secret", "fixture-secret", "private-fixture", "unknown/record"):
            self.assertNotIn(private, text)

    def test_only_exact_runtime_files_excluded_and_lock_inode_preserved(self):
        self.run_audit()
        lock = self.left / "wabidb/.lock"
        inode = lock.stat().st_ino
        lock.write_text("diagnostic-pid")
        (self.right / "tailcat").mkdir()
        (self.left / "tailcat").mkdir()
        (self.right / "tailcat/addr.txt").write_text("local-address")
        self.assertEqual(self.run_audit()["result"], "PASS")
        self.assertEqual(lock.stat().st_ino, inode)
        self.assertEqual(lock.read_text(), "diagnostic-pid")
        (self.left / "unknown/.lock").write_text("this-is-state")
        self.assertEqual(self.run_audit()["leftOnlyEntries"], 1)

    def test_actual_advisory_writer_lock_refuses_and_releases(self):
        lock = self.left / "wabidb/.lock"
        with lock.open("w+") as handle:
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.refuses("WRITER_ACTIVE")
        self.assertEqual(self.run_audit()["result"], "PASS")
        with lock.open("r+") as handle:
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)

    def test_killed_audit_releases_kernel_lock_without_inode_removal(self):
        self.run_audit()
        lock = self.left / "wabidb/.lock"
        inode = lock.stat().st_ino
        program = '''
import importlib.util,sys,time
spec=importlib.util.spec_from_file_location("audit_child",sys.argv[1])
m=importlib.util.module_from_spec(spec);sys.modules[spec.name]=m;spec.loader.exec_module(m)
def hold(self,count):
    print("locked",flush=True);time.sleep(30)
m.Budget.bytes=hold
m.compare(*sys.argv[2:])
'''
        child = subprocess.Popen([sys.executable, "-c", program, str(SCRIPT), str(self.left),
                                  str(self.left / "uploads"), str(self.right), str(self.right / "uploads")],
                                 stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
        try:
            with selectors.DefaultSelector() as selector:
                selector.register(child.stdout, selectors.EVENT_READ)
                self.assertTrue(selector.select(5), "audit child reached its locked read")
            self.assertEqual(child.stdout.readline().strip(), "locked")
            with lock.open("r+") as handle:
                with self.assertRaises(BlockingIOError):
                    fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
            child.kill()
            child.wait(timeout=5)
            with lock.open("r+") as handle:
                fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.assertEqual(lock.stat().st_ino, inode)
        finally:
            if child.poll() is None:
                child.kill(); child.wait(timeout=5)
            child.stdout.close(); child.stderr.close()

    def test_live_restore_guards_required_validated_and_never_removed(self):
        self.refuses("MISSING_INACTIVE_GUARD", inactive=True)
        for relative, content in audit.LIVE_GUARDS.items():
            (self.right / relative).write_bytes(content)
        self.assertEqual(self.run_audit(inactive=True)["result"], "PASS")
        self.assertEqual(self.run_audit()["rightOnlyEntries"], 2)
        (self.right / "wabidb/writer-fenced-v1").write_bytes(b"wrong")
        self.refuses("INVALID_INACTIVE_GUARD", inactive=True)
        self.assertTrue((self.right / "wabidb/live-checkpoint-v1").exists())

    def test_symlink_unsupported_file_and_hardlink_refused(self):
        path = self.right / "unknown/link"
        path.symlink_to(self.left / "jwt_secret")
        self.refuses("UNSUPPORTED_ENTRY")
        path.unlink()
        os.mkfifo(path)
        self.refuses("UNSUPPORTED_ENTRY")
        path.unlink()
        os.link(self.left / "jwt_secret", path)
        self.refuses("UNSUPPORTED_ENTRY")

    def test_legacy_root_lock_and_symlink_lock_refused(self):
        (self.left / ".lock").write_text("old-pid")
        self.refuses("LEGACY_LOCK")
        (self.left / ".lock").unlink()
        (self.left / "wabidb/.lock").symlink_to(self.left / "jwt_secret")
        with self.assertRaises(OSError):
            self.run_audit()

    def test_overlap_and_symlink_root_refused(self):
        with self.assertRaisesRegex(audit.Refused, "OVERLAPPING_ROOTS"):
            audit.compare(self.left, self.left / "uploads", self.left, self.left / "uploads")
        link = self.root / "link"
        link.symlink_to(self.left, target_is_directory=True)
        with self.assertRaisesRegex(audit.Refused, "UNSAFE_ROOT"):
            audit.compare(link, link / "uploads", self.right, self.right / "uploads")

    def test_external_and_embedded_upload_mapping(self):
        external = self.root / "external"
        shutil.move(self.right / "uploads", external)
        result = audit.compare(self.left, self.left / "uploads", self.right, external)
        self.assertEqual(result["result"], "PASS")
        (external / "empty").rmdir()
        self.assertEqual(audit.compare(self.left, self.left / "uploads", self.right,
                                      external)["leftOnlyEntries"], 1)

    def test_limits_and_deadline_release_locks(self):
        for limits, reason in [(audit.Limits(entries=1), "INVENTORY_LIMIT"),
                               (audit.Limits(file_bytes=1), "BYTE_LIMIT"),
                               (audit.Limits(path_bytes=1), "INVENTORY_LIMIT"),
                               (audit.Limits(entries=0), "INVALID_LIMIT")]:
            self.refuses(reason, limits=limits)
        with patch.object(audit.time, "monotonic", side_effect=[0, 121]):
            self.refuses("DEADLINE")
        self.assertEqual(self.run_audit()["result"], "PASS")

    def test_one_other_byte_in_the_database_is_a_difference(self):
        (self.right / audit.DATABASE).write_bytes(b"every row of the servez")
        receipt = self.run_audit()
        self.assertEqual((receipt["result"], receipt["changedEntries"]), ("FAIL", 1))

    def test_a_folder_without_a_database_is_refused(self):
        (self.right / audit.DATABASE).write_bytes(b"")
        self.refuses("MISSING_CORE_MATERIAL")
        (self.right / audit.DATABASE).unlink()
        self.refuses("MISSING_CORE_MATERIAL")

    def test_missing_and_invalid_keys_refused(self):
        (self.right / "jwt_secret").unlink()
        (self.right / "jwt_secret").mkdir()
        self.refuses("MISSING_CORE_MATERIAL")
        (self.right / "jwt_secret").rmdir()
        (self.right / "jwt_secret").write_text("secret")
        (self.right / "wabidb/root_key").write_text("invalid")
        self.refuses("MISSING_CORE_MATERIAL")

    def test_rotated_signing_key_is_opt_in_and_checked(self):
        (self.right / "jwt_secret").write_text("ab" * 32)
        receipt = self.run_audit()
        self.assertEqual(receipt["result"], "FAIL")
        self.assertEqual(receipt["changedEntries"], 1)
        receipt = self.run_audit(rotated_signing_key=True)
        self.assertEqual(receipt["result"], "PASS")
        self.assertTrue(receipt["signingKeyRotated"])
        self.assertNotIn("abab", json.dumps(receipt))
        # Any other difference still fails.
        (self.right / "unknown/record").write_text("different")
        self.assertEqual(self.run_audit(rotated_signing_key=True)["result"], "FAIL")
        (self.right / "unknown/record").write_text("private-fixture-content")
        # The new key must be 64 hex characters and differ from the old one.
        for bad in ("not-hex-" * 8, "ab" * 31, "ab" * 200):
            (self.right / "jwt_secret").write_text(bad)
            self.refuses("INVALID_ROTATED_KEY", rotated_signing_key=True)
        (self.right / "jwt_secret").write_text("")
        self.refuses("MISSING_CORE_MATERIAL", rotated_signing_key=True)
        (self.left / "jwt_secret").write_text("cd" * 32)
        (self.right / "jwt_secret").write_text("cd" * 32)
        self.refuses("SIGNING_KEY_NOT_ROTATED", rotated_signing_key=True)
        output = subprocess.run([sys.executable, str(SCRIPT), "--left-data", str(self.left),
                                 "--left-uploads", str(self.left / "uploads"), "--right-data", str(self.right),
                                 "--right-uploads", str(self.right / "uploads"), "--rotated-signing-key"],
                                text=True, capture_output=True, timeout=10)
        self.assertEqual(json.loads(output.stdout)["reason"], "SIGNING_KEY_NOT_ROTATED")
        (self.right / "jwt_secret").write_text("ef" * 32)
        output = subprocess.run([sys.executable, str(SCRIPT), "--left-data", str(self.left),
                                 "--left-uploads", str(self.left / "uploads"), "--right-data", str(self.right),
                                 "--right-uploads", str(self.right / "uploads"), "--rotated-signing-key"],
                                text=True, capture_output=True, timeout=10)
        self.assertEqual(output.returncode, 0, output.stdout)
        self.assertEqual(json.loads(output.stdout)["result"], "PASS")

    def test_mutating_file_detected_and_cli_failure_redacted(self):
        original = os.read
        mutated = False
        def mutate(fd, count):
            nonlocal mutated
            chunk = original(fd, count)
            if (chunk and not mutated
                    and os.fstat(fd).st_ino == (self.left / "unknown/record").stat().st_ino):
                mutated = True
                with (self.left / "unknown/record").open("a") as handle:
                    handle.write("changed-during-read")
            return chunk
        with patch.object(audit.os, "read", side_effect=mutate):
            self.refuses("TREE_CHANGED")
        output = subprocess.run([sys.executable, str(SCRIPT), "--left-data", str(self.root / "missing-secret-path"),
                                 "--left-uploads", str(self.left / "uploads"), "--right-data", str(self.right),
                                 "--right-uploads", str(self.right / "uploads")],
                                text=True, capture_output=True, timeout=10)
        self.assertEqual(output.returncode, 1)
        self.assertEqual(output.stderr, "")
        self.assertEqual(json.loads(output.stdout)["result"], "REFUSED")
        self.assertNotIn(str(self.root), output.stdout)


if __name__ == "__main__":
    unittest.main()
