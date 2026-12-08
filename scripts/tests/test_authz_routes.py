"""Fence for docs/audits/authz-routes.json, the API route table.

The default-deny contract
(core/crates/wabi-server/tests/authz_default_deny_contract.rs) sends an
anonymous request to every route in that table and requires a 401/403 unless
the route is listed as public or as using a non-account credential. It only
sees the routes the table lists, so the table must match the source: this test
regenerates it in memory and fails when the committed copy is stale.
"""
from __future__ import annotations

import difflib
import importlib.util
import json
import pathlib
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
GENERATOR = ROOT / "scripts/security/generate_authz_matrix.py"
TABLE = ROOT / "docs/audits/authz-routes.json"


def _generator():
    spec = importlib.util.spec_from_file_location("generate_authz_matrix", GENERATOR)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class AuthzRouteTableTest(unittest.TestCase):
    def test_committed_route_table_matches_source(self):
        generator = _generator()
        expected = generator.render_route_table(generator.route_table())
        committed = TABLE.read_text() if TABLE.exists() else ""
        if committed != expected:
            diff = "".join(difflib.unified_diff(
                committed.splitlines(True), expected.splitlines(True),
                "committed docs/audits/authz-routes.json", "regenerated from source", n=2))
            self.fail(
                "docs/audits/authz-routes.json is out of date with the routes in "
                "core/crates/wabi-server/src/api.\n"
                "Re-run `python3 scripts/security/generate_authz_matrix.py` and commit the result, "
                "then run `cargo test -p wabi-server --test authz_default_deny_contract`.\n"
                "A new route must refuse an anonymous caller (401/403). Add it to PUBLIC_ROUTES in "
                "core/crates/wabi-server/tests/authz_default_deny_contract.rs only if it is meant "
                "to be public, with the reason and the doc or test that says so.\n\n" + diff[:6000])

    def test_table_entries_are_well_formed(self):
        routes = json.loads(TABLE.read_text())["routes"]
        self.assertGreater(len(routes), 300)
        seen = set()
        for route in routes:
            self.assertEqual(set(route), {"method", "path", "handler", "source", "gate"}, route)
            self.assertIn(route["method"], {"GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS", "ANY"})
            self.assertTrue(route["path"].startswith("/"), route)
            self.assertFalse(route["path"].startswith("/api/"), route)
            self.assertRegex(route["source"], r"^core/crates/wabi-server/src/api/.+\.rs:\d+$")
            key = (route["method"], route["path"], route["gate"])
            self.assertNotIn(key, seen)
            seen.add(key)

    def test_uncompiled_and_fixture_routers_stay_out(self):
        routes = json.loads(TABLE.read_text())["routes"]
        sources = {route["source"].rsplit(":", 1)[0] for route in routes}
        # api/mesh.rs is not compiled; preview.rs test routers are fixtures.
        self.assertNotIn("core/crates/wabi-server/src/api/mesh.rs", sources)
        self.assertNotIn("/echo", {route["path"] for route in routes})


if __name__ == "__main__":
    unittest.main()
