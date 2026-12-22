#!/usr/bin/env python3
"""Regenerate docs/audits/2026-11-authorization-matrix.md from source.

Completeness matters more than polish here: every `.route(...)` declaration in
`core/crates/wabi-server/src/api/**` and every `socket.on("...")` in
`socketio/wiring.rs` is emitted, with the guard tokens that are actually present
in the handler body. Rows marked `REVIEW` have no handler-level guard token and
must be adjudicated by a human (the audit report lists them).

    python3 scripts/security/generate_authz_matrix.py
"""
from __future__ import annotations

import glob
import json
import pathlib
import re

ROOT = pathlib.Path(__file__).resolve().parents[2]
API = ROOT / "core/crates/wabi-server/src/api"
WIRING = ROOT / "core/crates/wabi-server/src/socketio/wiring.rs"
OUT = ROOT / "docs/audits/2026-11-authorization-matrix.md"
ROUTES_JSON = ROOT / "docs/audits/authz-routes.json"
METHODS = ("get", "post", "put", "delete", "patch", "head", "options", "any")

# --- Machine-readable route table (docs/audits/authz-routes.json) -----------
#
# The table lists every production HTTP route reachable from
# `api::routes::create_api_router`, with the path as that router sees it (no
# `/api` prefix; `app_router.rs` nests the whole router under `/api`). It is
# built by walking `.route` / `.nest` / `.merge` calls from that function, so a
# router that is never mounted cannot appear in it. The default-deny contract
# (`core/crates/wabi-server/tests/authz_default_deny_contract.rs`) sends an
# anonymous request to every entry.
#
# A `.route(...)` declaration in `src/api/**` that the walk does not reach must
# be explained here or the generator fails, so a new router that is not wired
# in (or wired in a way the walk does not understand) is noticed.
#
# Files under `src/api/` whose routes are deliberately not in the table:
UNREACHED_API_FILES = {
    # Not declared in api/mod.rs, so not compiled: /api/mesh/* falls through
    # to the API 404 (guard-model primer Part 5, sharp edge 9).
    "core/crates/wabi-server/src/api/mesh.rs": "not compiled (no `mod mesh` in api/mod.rs)",
}
# Route declarations inside a `#[cfg(test)]` module are test-fixture routers
# (for example the redirect/echo servers in api/preview.rs tests); they are
# never mounted in production and are skipped by `in_test_module`.
#
# Routes outside `src/api/` are not under create_api_router and are therefore
# not in the table: `app_router.rs` (/health, /livez, /readyz, /metrics,
# /uploads, /ws; covered by tests/metrics_access_contract.rs and
# tests/upload_range_contract.rs; the AI app routes /mcp/{id}* and their
# /.well-known discovery, covered by tests/ai_connections_contract.rs),
# `checkpoint_jobs.rs` (operator checkpoint
# routes merged in app_router after the /api nest; covered by
# tests/checkpoint_operator_contract.rs), `websocket.rs` (/ws), the helper,
# inbox and replica binaries (their own listeners), `socket.rs` (not compiled:
# no `mod socket` in lib.rs) and the test-fixture routers in anchor.rs,
# rate_limit.rs, bot_delivery.rs and helper_client.rs.
#
# `crate::domain_modules::mount` in create_api_router adds `/domains/<id>`
# routes only for host-supplied modules; the stock server has none
# (domain_modules.rs), so nothing is listed for it.
ROUTER_ROOT = (API / "routes.rs", "create_api_router")
# Mounts that depend on a runtime condition at router build time. The key is
# the `if <fn>()` condition that encloses the `.nest`/`.merge`; an unknown
# condition stops the generator rather than being guessed.
ENV_GATES = {
    # api/routes.rs: /sync is nested only when WABIDB_EXPERIMENTAL_REPLICATION
    # is truthy when the router is built.
    "experimental_replication_enabled": "env:WABIDB_EXPERIMENTAL_REPLICATION",
    # api/field.rs: without WABI_FIELD_PILOT=1 only a /capability stub (plus
    # a fallback) is mounted (early return); both authenticate, then answer
    # 404. The session routes need the flag.
    "pilot_enabled": "env:WABI_FIELD_PILOT",
}
# A route mounted only while that condition is false gets the gate
# "env-unset:<VAR>"; one mounted only while it is true gets "env:<VAR>".
# Module files whose path does not follow `api/<mod>.rs` / `api/<mod>/mod.rs`.
MODULE_FILES = {
    # api/workspace.rs: `#[path = "workspace_conversion.rs"] mod conversion;`
    "conversion": API / "workspace_conversion.rs",
    # Stores that keep their two routes beside them, outside api/.
    "conversation_bots": API.parent / "conversation_bots.rs",
    "file_offers": API.parent / "file_offers.rs",
}

GUARD_TOKENS = [
    ("require_socket_channel", "channel policy"),
    ("can_access_channel", "channel policy"),
    ("can_access_dm", "DM policy"),
    ("require_access", "channel policy"),
    ("channel_access", "channel_access module"),
    ("resolve_identity", "socket identity"),
    ("admin_auth", "admin_auth (legacy admin extractor)"),
    ("is_owner", "owner"),
    ("require_owner", "owner"),
    ("require_admin", "admin"),
    ("authenticate", "authentication helper"),
    ("admin_only", "admin"),
    ("min_role", "role"),
    ("membership_gate", "membership gate"),
    ("check_revocation", "revocation"),
    ("token_revoked", "revocation"),
    ("checkpoint_operator", "operator capability"),
    ("require_helper", "helper capability"),
    ("verify_signature", "signature"),
    ("game_sync_enabled", "runtime add-on gate"),
    ("gate", "gate"),
]

# Hand-adjudicated rows. A REVIEW row is never silently filled in; this table
# records the reasoning for events that intentionally have no resource guard.
MANUAL = {
    "on_game_leave": "no resource guard by design: only removes the caller's own "
                     "socket from a broadcast room; runtime add-on gate + bounded "
                     "channelId applied. Refusing to leave on revoked access would "
                     "keep a removed user subscribed (2026-11 audit F-08)",
}


def routes_in(path: pathlib.Path):
    """Yield (line_no, path, methods, handler_expr) for each .route(...) call."""
    lines = path.read_text(errors="replace").splitlines()
    i = 0
    while i < len(lines):
        if ".route(" in lines[i]:
            start = i
            buf = lines[i]
            depth = buf.count("(") - buf.count(")")
            while depth > 0 and i + 1 < len(lines):
                i += 1
                buf += "\n" + lines[i]
                depth += lines[i].count("(") - lines[i].count(")")
            m = re.search(r'\.route\(\s*"([^"]+)"\s*,\s*(.*)', buf, re.S)
            if m:
                pathstr, rest = m.group(1), m.group(2)
                methods = [x.upper() for x in METHODS if re.search(rf"\b{x}\s*\(", rest)]
                handlers = [h for h in re.findall(
                    r"\b(?:get|post|put|delete|patch|head|options|any)\s*\(\s*([\w:]+)", rest)
                    if h not in ("move", "async", "crate", "pub")]
                yield start + 1, pathstr, methods or ["?"], ", ".join(dict.fromkeys(handlers)) or "(inline closure)"
        i += 1


def nests_in(path: pathlib.Path):
    text = path.read_text(errors="replace")
    return [(m.group(1), m.group(2)) for m in re.finditer(r'\.nest\(\s*"([^"]+)"\s*,\s*(?:\w+::)*(\w+)::routes', text)]


def module_prefix_map():
    """prefix -> module name, from api/routes.rs and app_router.rs."""
    out = {}
    for f in [API / "routes.rs", ROOT / "core/crates/wabi-server/src/app_router.rs"]:
        for prefix, module in nests_in(f):
            out[module] = prefix
    # documented nests that use a qualified path or a non-standard spelling
    out.setdefault("preview", "(root-level)")
    out.setdefault("whiteboard", "/whiteboard")
    return out


def handler_guard(handler: str, corpus: str) -> str:
    if handler == "(inline closure)":
        return "inline closure — REVIEW (usually a test/router fixture)"
    if not handler or handler.startswith("("):
        return "router-level only"
    name = handler.split("::")[-1]
    if name in MANUAL:
        return MANUAL[name]
    m = re.search(rf"\b(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+{re.escape(name)}\s*\(", corpus)
    if not m:
        return "handler not in scanned corpus — REVIEW"
    signature = corpus[m.start(): corpus.find("{", m.start()) + 1]
    # Body only, until the matching closing brace. Keeps a later handler's
    # guard tokens from being mis-attributed to this one.
    start = corpus.find("{", m.start())
    depth, end = 0, start
    for j in range(start, min(len(corpus), start + 40000)):
        if corpus[j] == "{":
            depth += 1
        elif corpus[j] == "}":
            depth -= 1
            if depth == 0:
                end = j + 1
                break
    body = corpus[start:end]
    window = signature + body
    found = [label for token, label in GUARD_TOKENS if token in body]
    if "AuthUser" in signature:
        found.insert(0, "AuthUser bearer")
    elif "AuthUser" in body:
        found.insert(0, "AuthUser (body)")
    return ", ".join(dict.fromkeys(found)) if found else "no handler-level token — REVIEW"


def socket_events():
    lines = WIRING.read_text(errors="replace").splitlines()
    events = []
    i = 0
    while i < len(lines):
        m = re.search(r'socket\.on\(\s*"([^"]+)"', lines[i])
        if m:
            start, name = i + 1, m.group(1)
            buf = lines[i]
            depth = buf.count("{") - buf.count("}")
            while i + 1 < len(lines) and (depth > 0 or "});" not in buf):
                i += 1
                buf += "\n" + lines[i]
                depth += lines[i].count("{") - lines[i].count("}")
            handlers = re.findall(r"\b(on_[a-z0-9_]+|handle_[a-z0-9_]+)\s*\(", buf)
            outer = []
            if "scoped_socket_event" in buf:
                outer.append("scoped_socket_event")
            if "membership_gate" in buf:
                outer.append("membership_gate.read_owned()")
            if "crate::instance_operations::scoped" in buf:
                outer.append("instance_operations::scoped")
            events.append((start, name, ", ".join(dict.fromkeys(handlers)) or "(inline)",
                           " + ".join(outer) or "REVIEW: no scoped wrapper"))
        i += 1
    return events


def _strip_line_comments(text: str) -> str:
    """Blank out whole-line `//` comments, keeping offsets and line numbers."""
    return re.sub(r"(?m)^([ \t]*)//[^\n]*", lambda m: m.group(1) + " " * (len(m.group(0)) - len(m.group(1))), text)


def _balanced(text: str, open_at: int) -> int:
    """Index just past the parenthesis/brace matching text[open_at]."""
    pairs = {"(": ")", "{": "}"}
    opener = text[open_at]
    closer = pairs[opener]
    depth = 0
    j = open_at
    in_str = False
    while j < len(text):
        c = text[j]
        if in_str:
            if c == "\\":
                j += 1
            elif c == '"':
                in_str = False
        elif c == '"':
            in_str = True
        elif c == opener:
            depth += 1
        elif c == closer:
            depth -= 1
            if depth == 0:
                return j + 1
        j += 1
    raise SystemExit(f"unbalanced {opener} at offset {open_at}")


def in_test_module(text: str, offset: int) -> bool:
    """True when `offset` lies inside a `#[cfg(test)] mod ... { }` block."""
    for m in re.finditer(r"#\[cfg\(test\)\]\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+\w+\s*\{", text):
        start = m.end() - 1
        if start <= offset < _balanced(text, start):
            return True
    return False


def _module_file(module: str) -> pathlib.Path:
    if module in MODULE_FILES:
        return MODULE_FILES[module]
    for candidate in (API / f"{module}.rs", API / module / "mod.rs"):
        if candidate.exists():
            return candidate
    raise SystemExit(f"route table: no source file for module `{module}`")


def _router_fn(path: pathlib.Path, name: str):
    """(text, body_start, body_end) of the first non-test `fn name(`."""
    text = _strip_line_comments(path.read_text(errors="replace"))
    for m in re.finditer(rf"\bfn\s+{re.escape(name)}\s*[(<]", text):
        if in_test_module(text, m.start()):
            continue
        brace = text.find("{", text.find(")", m.end()))
        return text, brace, _balanced(text, brace)
    raise SystemExit(f"route table: no `fn {name}` in {path.relative_to(ROOT)}")


def _target(expr: str, current: pathlib.Path):
    """Resolve a router-producing call like `super::lore::routes(state)`."""
    m = re.match(r"\s*((?:\w+::)*)(\w+)\s*\(", expr)
    if not m:
        raise SystemExit(f"route table: cannot resolve router expression `{expr.strip()[:80]}`")
    parts = [p for p in m.group(1).split("::") if p and p not in ("crate", "super", "self", "api")]
    if not parts:
        return current, m.group(2)
    return _module_file(parts[-1]), m.group(2)


def _gate(text: str, body_start: int, offset: int) -> str | None:
    """The cfg feature or runtime condition a mount at `offset` depends on."""
    stmt_start = max(text.rfind(";", body_start, offset), body_start)
    cfg = re.search(r'#\[cfg\(feature\s*=\s*"([^"]+)"\)\]', text[stmt_start:offset])
    if cfg:
        return f"feature:{cfg.group(1)}"
    def condition(head: str):
        cond = re.search(r"\bif\s+(!?)\s*([\w:]+)\s*\(\s*\)\s*$", head)
        if not cond:
            if re.search(r"\b(?:if|else|match)\b[^;{}]*$", head):
                raise SystemExit("route table: mount under an unrecognised conditional")
            return None
        name = cond.group(2).split("::")[-1]
        if name not in ENV_GATES:
            raise SystemExit(f"route table: unknown mount condition `if {cond.group(1)}{cond.group(2)}()`")
        return ENV_GATES[name], bool(cond.group(1))

    def unset(gate: str) -> str:
        return gate.replace("env:", "env-unset:", 1)

    # Innermost unclosed `{` between the body start and the call; a closed
    # `if cond() { ... return ... }` before the call gates what follows it.
    stack = []
    for j in range(body_start + 1, offset):
        if text[j] == "{":
            stack.append(j)
        elif text[j] == "}" and stack:
            brace = stack.pop()
            if not stack and re.search(r"\breturn\b", text[brace:j]):
                found = condition(text[body_start:brace])
                if found:
                    gate, negated = found
                    return gate if negated else unset(gate)
    for brace in reversed(stack):
        found = condition(text[body_start:brace])
        if found:
            gate, negated = found
            return unset(gate) if negated else gate
    return None


def _method_handlers(rest: str):
    """[(METHOD, handler)] from a method-router expression."""
    out = []
    for m in re.finditer(r"\b(get|post|put|delete|patch|head|options|any)\s*\(\s*([\w:]+|\||move\b|async\b)", rest):
        handler = m.group(2)
        if handler in ("|", "move", "async"):
            handler = "(inline closure)"
        out.append((m.group(1).upper(), handler))
    if not out:
        raise SystemExit(f"route table: no method in `{rest.strip()[:80]}`")
    return out


def _walk(path: pathlib.Path, name: str, prefix: str, gate, seen: set, out: list):
    text, body_start, body_end = _router_fn(path, name)
    rel = str(path.relative_to(ROOT))
    j = body_start
    call = re.compile(r"\.(route|nest|merge)\s*\(")
    while True:
        m = call.search(text, j, body_end)
        if not m:
            break
        open_at = m.end() - 1
        close = _balanced(text, open_at)
        args = text[open_at + 1: close - 1]
        kind = m.group(1)
        local_gate = _gate(text, body_start, m.start()) or gate
        line = text.count("\n", 0, m.start()) + 1
        if kind == "route":
            pm = re.match(r'\s*"([^"]+)"\s*,(.*)', args, re.S)
            if not pm:
                raise SystemExit(f"route table: non-literal route path at {rel}:{line}")
            # axum 0.8: a nested "/" route answers at the bare prefix.
            full = (prefix or "/") if pm.group(1) == "/" else prefix + pm.group(1)
            seen.add((rel, line))
            for method, handler in _method_handlers(pm.group(2)):
                out.append({"method": method, "path": full, "handler": handler,
                            "source": f"{rel}:{line}", "gate": local_gate})
        else:
            if "Router::new" in args:
                raise SystemExit(f"route table: inline router at {rel}:{line}; give it a named fn")
            if kind == "nest":
                nm = re.match(r'\s*"([^"]+)"\s*,(.*)', args, re.S)
                if not nm:
                    raise SystemExit(f"route table: non-literal nest prefix at {rel}:{line}")
                sub_prefix, expr = prefix + nm.group(1), nm.group(2)
            else:
                sub_prefix, expr = prefix, args
            sub_path, sub_name = _target(expr, path)
            _walk(sub_path, sub_name, sub_prefix, local_gate, seen, out)
        j = close


def route_table():
    """Production routes under create_api_router, for authz-routes.json."""
    seen: set = set()
    out: list = []
    _walk(ROUTER_ROOT[0], ROUTER_ROOT[1], "", None, seen, out)
    # Every api/** route declaration must be reached, be test-only, or be in
    # an explicitly excluded file.
    for f in sorted(glob.glob(str(API / "**/*.rs"), recursive=True)):
        p = pathlib.Path(f)
        rel = str(p.relative_to(ROOT))
        if rel in UNREACHED_API_FILES:
            continue
        text = _strip_line_comments(p.read_text(errors="replace"))
        for m in re.finditer(r"\.route\(", text):
            line = text.count("\n", 0, m.start()) + 1
            if (rel, line) in seen or in_test_module(text, m.start()):
                continue
            raise SystemExit(
                f"route table: {rel}:{line} declares a route that is not reachable from "
                "create_api_router; mount it, or explain it in UNREACHED_API_FILES")
    out.sort(key=lambda r: (r["path"], r["method"], r["gate"] or ""))
    keys = [(r["method"], r["path"], r["gate"]) for r in out]
    dupes = {k for k in keys if keys.count(k) > 1}
    if dupes:
        raise SystemExit(f"route table: duplicate routes {sorted(dupes)}")
    return out


def render_route_table(routes) -> str:
    doc = {
        "_generated": "python3 scripts/security/generate_authz_matrix.py; do not hand-edit",
        "_scope": "production HTTP routes under api::routes::create_api_router; paths omit the /api "
                  "prefix added by app_router.rs. gate: null = always mounted; feature:<f> = cargo "
                  "feature; env:<VAR> = mounted only when VAR is truthy at router build",
        # The file only, without the line: the table should change when a route
        # does, not every time an edit above one moves it down a line.
        "routes": [dict(r, source=r["source"].rsplit(":", 1)[0]) for r in routes],
    }
    return json.dumps(doc, indent=1) + "\n"


def main() -> None:
    api_files = sorted(glob.glob(str(API / "**/*.rs"), recursive=True))
    src = ROOT / "core/crates/wabi-server/src"
    other_files = [f for f in sorted(glob.glob(str(src / "**/*.rs"), recursive=True))
                   if "/api/" not in f and f not in api_files]
    all_files = api_files + other_files
    corpus = "\n".join(pathlib.Path(f).read_text(errors="replace") for f in all_files)
    prefixes = module_prefix_map()

    rows = []
    for f in api_files:
        p = pathlib.Path(f)
        rel = str(p.relative_to(ROOT))
        mod = p.stem
        prefix = prefixes.get(mod, "")
        for ln, pstr, methods, handler in routes_in(p):
            guard = handler_guard(handler.split(", ")[0], corpus)
            rows.append((rel, ln, prefix, pstr, "/".join(methods), handler, guard, "API"))
    for f in other_files:
        p = pathlib.Path(f)
        rel = str(p.relative_to(ROOT))
        for ln, pstr, methods, handler in routes_in(p):
            guard = handler_guard(handler.split(", ")[0], corpus)
            rows.append((rel, ln, "(root/helper/test)", pstr, "/".join(methods), handler, guard, "other"))

    events = socket_events()

    lines = [
        "# Wabi authorization matrix — 2026-11-03 backend security audit",
        "",
        "> **Generated, do not hand-edit.** Regenerate with",
        "> `python3 scripts/security/generate_authz_matrix.py`.",
        "> Source of truth: `core/crates/wabi-server/src/api/routes.rs`",
        "> (HTTP nests), each module's `routes()` (` .route(...)` calls), and",
        "> `core/crates/wabi-server/src/socketio/wiring.rs` (Socket.IO events).",
        "",
        "## How to read the guard column",
        "",
        "The `Guard evidence` column is derived from tokens in the handler's",
        "signature/body, not from a claim that the guard is sufficient. `REVIEW`",
        "means no handler-level guard token was found: those rows are the ones a",
        "reviewer must adjudicate by hand. Every HTTP request also passes through",
        "the router-level layers in `app_router.rs` (rate limiting, IP deny, JSON",
        "body budget, `RequestBodyLimitLayer`/`DefaultBodyLimit`, CORS,",
        "compression, tracing); those are *not* authorization and are not counted",
        "as a guard. Socket.IO connections pass the namespace middleware in",
        "`wiring.rs` (`SioIdentity` + bearer/revocation checks) before any event",
        "handler runs.",
        "",
        "September's boundary passes (channel access, call admission, call state,",
        "Lore credentials) established `channel_access::require_access` as the",
        "shared REST/Socket.IO channel policy. October's new surface is the",
        "`game:*` family; see the audit report for its per-event adjudication.",
        "",
        f"## HTTP routes ({len(rows)} declarations; "
        f"{sum(r[7]=='API' for r in rows)} under `api/`)",
        "",
        "Rows marked `other` come from `app_router.rs` (operational endpoints),",
        "the helper/inbox/replica binaries and `socket.rs`, plus test-fixture",
        "routers in `anchor.rs`, `rate_limit.rs`, `bot_delivery.rs`,",
        "`checkpoint_jobs.rs` and `helper_client.rs`. They are listed so the",
        "inventory is complete; the `Guard evidence` column is a static token",
        "scan, not a claim that a fixture router is production-exposed.",
        "",
        "| Source | Scope | Prefix | Path | Method(s) | Handler | Guard evidence |",
        "| --- | --- | --- | --- | --- | --- | --- |",
    ]
    for rel, ln, prefix, pstr, methods, handler, guard, scope in rows:
        lines.append(f"| `{rel}:{ln}` | {scope} | `{prefix or '(nested)'}` | `{pstr}` | {methods} | `{handler}` | {guard} |")

    lines += [
        "",
        f"## Socket.IO events ({len(events)} registrations)",
        "",
        "| Line | Event | Handler | Outer guard | Handler guard evidence |",
        "| --- | --- | --- | --- | --- |",
    ]
    socket_corpus = "\n".join(pathlib.Path(f).read_text(errors="replace")
                              for f in glob.glob(str(ROOT / "core/crates/wabi-server/src/socketio/*.rs")))
    for ln, name, handlers, outer in events:
        guard = handler_guard(handlers.split(", ")[0], socket_corpus)
        lines.append(f"| `wiring.rs:{ln}` | `{name}` | `{handlers}` | {outer} | {guard} |")

    lines += [
        "",
        "## Known completeness limits",
        "",
        "- Nested routers inside `api/payments/`, `api/lore/` and similar",
        "  directories are listed with their local path; compose the full URL as",
        "  `/api` + the parent nest in `api/routes.rs` + the nested prefix.",
        "- `app_router.rs` adds `/health`, `/livez`, `/readyz`, `/metrics`,",
        "  `/uploads/{filename}`, `/ws/*` and `/api/*`; `/health`, `/livez` and",
        "  `/readyz` are deliberately unauthenticated operational endpoints.",
        "  `/metrics` requires an admin (`admin_auth`) or `WABI_METRICS_TOKEN`",
        "  unless `WABI_METRICS_PUBLIC=1` (see `docs/deployment/INSTALL.md`).",
        "- Handlers reached via `axum::routing::get(...)` written inside a",
        "  multi-line expression are still captured; `REVIEW` rows are listed so",
        "  a human can confirm the guard rather than assume one.",
        "- Socket.IO namespace completeness: all 97 `socket.on(` registrations",
        "  in `core/crates/wabi-server/src/` are in `wiring.rs` (0 elsewhere), so",
        "  the event table is complete. Handler bodies live in the 21 files",
        "  `include!`-ed by `socketio_impl.rs`; the guard token scan covers all",
        "  of them, not just `wiring.rs`." ,
        "- This is a static inventory. It does not prove that a guard is correct;",
        "  the September contract suites under `core/crates/wabi-server/tests/`",
        "  are the behavioural fence.",
        "",
    ]
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text("\n".join(lines))
    table = route_table()
    ROUTES_JSON.write_text(render_route_table(table))
    print(f"wrote {ROUTES_JSON.relative_to(ROOT)}: {len(table)} method/path entries")
    print(f"wrote {OUT.relative_to(ROOT)}: {len(rows)} HTTP routes, {len(events)} socket events, "
          f"{sum('REVIEW' in r[6] for r in rows)} HTTP REVIEW rows")


if __name__ == "__main__":
    main()
