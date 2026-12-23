#!/usr/bin/env python3
"""Wabi shared Media Node controller.

One physical Media Node can pair independently with many Wabi Authorities. Each
Authority issues its own node id/secret. This controller keeps those credentials
isolated, heartbeats outbound to every Authority, advertises one physical SFU to
each, claims only media_relay jobs, activates tenant-scoped rooms, and mints
short-lived backend tokens without handing SFU root secrets to an Authority.

This is intentionally dependency-free (Python stdlib only) so the operator path
can be wrapped by one Compose profile/command without introducing a hosted
control plane.
"""

from __future__ import annotations

import argparse
import base64
from collections import Counter
from contextlib import suppress
import hashlib
import hmac
from http.client import HTTPException
import ipaddress
import json
import os
from pathlib import Path
import queue
import secrets
import signal
import threading
import time
from typing import Any, Callable, NamedTuple, Union
from urllib.error import HTTPError, URLError
from urllib.parse import quote, urlsplit, urlunsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

STATE_VERSION = 1
USER_AGENT = "wabi-media-node/1"
DEFAULT_HEARTBEAT_SECONDS = 30.0
DEFAULT_POLL_SECONDS = 5.0
DEFAULT_TIMEOUT_SECONDS = 20.0
DEFAULT_MEDIA_TOKEN_TTL_SECONDS = 600
MAX_MEDIA_TOKEN_TTL_SECONDS = 3600
MAX_PERMISSION_RESPONSE_BYTES = 1024 * 1024
# LiveKit's list of the people in one room, with every track they publish. About 218
# people with a microphone, a camera and a screen fill one MiB. No limit is enough
# for somebody who wants it to be too large: LiveKit v1.13.6 takes a track name of
# any length inside a two-MiB message (pkg/rtc/participant.go, pkg/config/config.go).
MAX_LIST_RESPONSE_BYTES = 8 * 1024 * 1024
LIVEKIT_TIMEOUT_SECONDS = 10.0
MAX_REMOVAL_ROOMS = 64
MAX_REMOVAL_TAGS = 8
MAX_REMOVAL_IDENTITIES = 256
SIGN_IN_TAG_HEX = 16
# The largest difference between the Wabi server's clock and this machine's that
# the node works with.
CLOCK_DIFFERENCE_SECONDS = 300
WATCH_SECONDS = 3600
# How much longer a sign-out or a ban is watched after a device came back without
# Wabi. LiveKit signs every connected client a fresh token at joining and every
# five minutes, for ten minutes or for what is left of the token it joined with,
# whichever is longer (livekit/livekit v1.13.6 pkg/service/roommanager.go,
# refreshToken), and takes it for one minute more. Wabi's own tokens end within
# the first hour, so after that a device that has stayed away for twelve minutes
# holds none that still works.
RETURN_WATCH_SECONDS = 720
# The time between two looks is random, from the first to the second. Being removed
# tells an app when a look was. With a fixed time it could step out for each look and
# back in after it, and would never be seen again.
WATCH_LEAST_SECONDS = 10
WATCH_PERIOD_SECONDS = 30
WATCH_MAX_PER_ROOM = 1024
# How old a kick, a ban or a sign-out may be for the node to rely on what it saw
# itself, and how long it remembers an admission or a release. The second is
# longer by the clock difference: a cut-off is in the Wabi server's time, a mark
# is dropped by this machine's, and a mark must outlast every cut-off it speaks
# about.
VOUCH_SECONDS = 2 * WATCH_SECONDS
MARK_SECONDS = VOUCH_SECONDS + CLOCK_DIFFERENCE_SECONDS
# Marks one room holds. The Wabi server hands out 10 jobs a second to one address,
# with a burst of 20 (its app_router.rs and rate_limit.rs), so with that limit no
# more than 75,020 admissions are recorded in MARK_SECONDS and none is dropped
# early. Every new socket is a new identity, so one member can cause many.
MARKS_MAX_PER_ROOM = 80_000
# Removal jobs waiting for the worker, and results that could not be delivered.
MAX_QUEUED_REMOVALS = 1024
MAX_KEPT_REPORTS = 1024
# The pause after each result the removal worker sends. The Wabi server takes 10
# results a second from one address, with a burst of 20, and refuses the rest with
# 429 (its app_router.rs and rate_limit.rs). Join-token results share that
# allowance, so the worker uses at most half of it.
REMOVAL_GAP_SECONDS = 0.2
# How often a worker with nothing to do sends one kept result.
REMOVAL_IDLE_SECONDS = 1.0
# The pause after the Wabi server answered 429. It then lets ten more requests
# through each second. A whole pollSeconds would hold up the join token that waits
# behind a long row of removals.
BUSY_SECONDS = 1.0
# Stopping. Docker kills a container ten seconds after asking it to stop, so one
# session may spend HAND_BACK_SECONDS on what is unfinished, plus two results that
# are still on their way, and all sessions together get STOP_SECONDS.
HAND_BACK_SECONDS = 4.0
STOP_REPORT_TIMEOUT_SECONDS = 2.0
STOP_SECONDS = 8.0
REMOVAL_OPERATIONS = frozenset({"remove_participants", "remove_room_participants"})


class NoCredentialRedirects(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


class ControllerError(RuntimeError):
    pass


class AnswerTooLargeError(ControllerError):
    """LiveKit answered, but with more than the node reads."""


class RoomOwnershipError(ControllerError):
    """A job named a room or a community this pairing may not act in."""


class HttpStatusError(ControllerError):
    def __init__(self, status: int, body: str):
        super().__init__(f"HTTP {status}: {body[:400]}")
        self.status = status
        self.body = body


def log(message: str) -> None:
    print(f"[wabi-media-node] {message}", flush=True)


def normalize_base_url(value: str) -> str:
    value = value.strip().rstrip("/")
    if not (value.startswith("https://") or value.startswith("http://")):
        raise ControllerError("Authority URL must use http:// or https://")
    return value


def sent_in_the_clear(url: str) -> bool:
    """Plain http to a public address or name, as `helper_client.rs` decides it."""
    parts = urlsplit(url)
    if parts.scheme != "http":
        return False
    host = (parts.hostname or "").rstrip(".").lower()
    try:
        address = ipaddress.ip_address(host)
    except ValueError:
        local = (".local", ".lan", ".home", ".internal", ".home.arpa", ".localhost", ".localdomain", ".ts.net")
        return "." in host and not host.endswith(local)
    address = getattr(address, "ipv4_mapped", None) or address
    home = ["127.0.0.0/8", "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "169.254.0.0/16", "100.64.0.0/10",
            "::1/128", "fc00::/7", "fe80::/10"]
    return not any(address in ipaddress.ip_network(net) for net in home)


def require_string(obj: dict[str, Any], key: str) -> str:
    value = obj.get(key)
    if not isinstance(value, str) or not value.strip():
        raise ControllerError(f"config field {key!r} is required")
    return value.strip()


def optional_positive_int(obj: dict[str, Any], key: str) -> int | None:
    value = obj.get(key)
    if value is None:
        return None
    if not isinstance(value, int) or isinstance(value, bool) or value <= 0:
        raise ControllerError(f"config field {key!r} must be a positive integer")
    return value


def load_json(path: Path) -> dict[str, Any]:
    try:
        raw = path.read_text(encoding="utf-8")
    except FileNotFoundError as exc:
        raise ControllerError(f"config not found: {path}") from exc
    try:
        value = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise ControllerError(f"invalid JSON in {path}: {exc}") from exc
    if not isinstance(value, dict):
        raise ControllerError(f"{path} must contain a JSON object")
    return value


def atomic_write_private_json(path: Path, value: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_name(f".{path.name}.{secrets.token_hex(8)}.tmp")
    payload = json.dumps(value, indent=2, sort_keys=True) + "\n"
    fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(payload)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temp, path)
        try:
            os.chmod(path, 0o600)
        except OSError:
            pass
    except Exception:
        try:
            temp.unlink(missing_ok=True)
        finally:
            raise


def http_json(
    method: str,
    url: str,
    body: dict[str, Any] | None = None,
    headers: dict[str, str] | None = None,
    timeout: float = DEFAULT_TIMEOUT_SECONDS,
    allow_no_content: bool = False,
) -> dict[str, Any] | None:
    encoded = None
    request_headers = {
        "Accept": "application/json",
        "User-Agent": USER_AGENT,
    }
    if body is not None:
        encoded = json.dumps(body, separators=(",", ":")).encode("utf-8")
        request_headers["Content-Type"] = "application/json"
    if headers:
        request_headers.update(headers)

    request = Request(url, data=encoded, headers=request_headers, method=method)
    try:
        with build_opener(ProxyHandler({}), NoCredentialRedirects()).open(request, timeout=timeout) as response:
            status = response.status
            raw = response.read(MAX_PERMISSION_RESPONSE_BYTES + 1)
    except HTTPError as exc:
        exc.close()
        if allow_no_content and exc.code == 204:
            return None
        # A remote error may echo the pairing secret or node credential.
        raise HttpStatusError(exc.code, "request rejected") from exc
    except URLError as exc:
        raise ControllerError(f"network error contacting {url}: {exc.reason}") from exc

    if status == 204 and allow_no_content:
        return None
    if len(raw) > MAX_PERMISSION_RESPONSE_BYTES:
        raise ControllerError("HTTP JSON response too large")
    if not raw:
        return {}
    try:
        decoded = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ControllerError(f"non-JSON response from {url}") from exc
    if not isinstance(decoded, dict):
        raise ControllerError(f"unexpected JSON response shape from {url}")
    return decoded


def _b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def sign_hs256_jwt(claims: dict[str, Any], secret: str) -> str:
    header = {"alg": "HS256", "typ": "JWT"}
    encoded_header = _b64url(json.dumps(header, separators=(",", ":")).encode("utf-8"))
    encoded_claims = _b64url(json.dumps(claims, separators=(",", ":")).encode("utf-8"))
    signing_input = f"{encoded_header}.{encoded_claims}".encode("ascii")
    signature = hmac.new(secret.encode("utf-8"), signing_input, hashlib.sha256).digest()
    return f"{encoded_header}.{encoded_claims}.{_b64url(signature)}"


class MediaProfile:
    def __init__(self, config: dict[str, Any]):
        self.display_name = str(config.get("name") or "Wabi Media Node").strip()
        self.provider = require_string(config, "provider").lower()
        self.sfu_endpoint = require_string(config, "sfuEndpoint").rstrip("/")
        if not self.sfu_endpoint.startswith(("https://", "http://", "wss://", "ws://")):
            raise ControllerError("sfuEndpoint must use http(s) or ws(s)")
        region = config.get("region")
        self.region = region.strip() if isinstance(region, str) and region.strip() else None
        sharing = str(config.get("sharing") or "shared").strip().lower()
        if sharing not in {"private", "shared"}:
            raise ControllerError("sharing must be 'private' or 'shared'")
        self.sharing = sharing
        self.accepting_new_rooms = bool(config.get("acceptingNewRooms", True))

        capacity = config.get("capacity") or {}
        if not isinstance(capacity, dict):
            raise ControllerError("capacity must be a JSON object")
        self.max_rooms = optional_positive_int(capacity, "maxRooms")
        self.max_participants = optional_positive_int(capacity, "maxParticipants")
        self.max_participants_per_room = optional_positive_int(
            capacity, "maxParticipantsPerRoom"
        )

        self.heartbeat_seconds = float(
            config.get("heartbeatSeconds", DEFAULT_HEARTBEAT_SECONDS)
        )
        self.poll_seconds = float(config.get("pollSeconds", DEFAULT_POLL_SECONDS))
        if self.heartbeat_seconds < 5:
            raise ControllerError("heartbeatSeconds must be at least 5")
        if self.poll_seconds < 1:
            raise ControllerError("pollSeconds must be at least 1")

        # Root backend credentials stay on the Media Node. Authorities request a
        # short-lived scoped token through the outbound job channel instead.
        self.livekit_api_key = os.environ.get("LIVEKIT_API_KEY", "").strip()
        self.livekit_api_secret = os.environ.get("LIVEKIT_API_SECRET", "").strip()

    def ensure_token_signing_ready(self) -> None:
        if self.provider != "livekit":
            return
        if not self.livekit_api_key or not self.livekit_api_secret:
            raise ControllerError(
                "LIVEKIT_API_KEY and LIVEKIT_API_SECRET are required on a LiveKit Media Node"
            )
        if self.sharing == "shared" and (
            self.livekit_api_key == "disabled" or self.livekit_api_secret == "disabled"
        ):
            raise ControllerError("shared Media Nodes may not use the placeholder LiveKit key")

    def advertisement(self) -> dict[str, Any]:
        return {
            "provider": self.provider,
            "region": self.region,
            "sharing": self.sharing,
            "sfuEndpoint": self.sfu_endpoint,
            "acceptingNewRooms": self.accepting_new_rooms,
            "maxRooms": self.max_rooms,
            "maxParticipants": self.max_participants,
            "maxParticipantsPerRoom": self.max_participants_per_room,
            # Do not invent runtime occupancy. Hard admission accounting is a
            # later layer; unknown is more honest than fake zeroes.
            "activeRooms": None,
            "activeParticipants": None,
        }

    def mint_livekit_token(self, payload: dict[str, Any]) -> dict[str, Any]:
        self.ensure_token_signing_ready()
        if self.provider != "livekit":
            raise ControllerError(f"provider {self.provider!r} cannot mint a LiveKit token")

        external_room = payload.get("externalRoomName")
        identity = payload.get("identity")
        if not isinstance(external_room, str) or not external_room:
            raise ControllerError("mint_token job missing externalRoomName")
        if not isinstance(identity, str) or not identity:
            raise ControllerError("mint_token job missing identity")

        display_name = payload.get("displayName")
        if not isinstance(display_name, str) or not display_name.strip():
            display_name = identity
        display_name = display_name.strip()[:128]

        grants = payload.get("grants") or {}
        if not isinstance(grants, dict):
            raise ControllerError("mint_token grants must be an object")
        can_publish = bool(grants.get("canPublish", False))
        can_subscribe = bool(grants.get("canSubscribe", True))
        can_publish_data = bool(grants.get("canPublishData", True))
        raw_sources = grants.get("canPublishSources") or []
        if not isinstance(raw_sources, list):
            raise ControllerError("canPublishSources must be an array")
        allowed_sources = {"camera", "microphone", "screen_share", "screen_share_audio"}
        sources = [
            source
            for source in raw_sources
            if isinstance(source, str) and source in allowed_sources
        ]
        if not can_publish:
            sources = []

        ttl = payload.get("ttlSeconds", DEFAULT_MEDIA_TOKEN_TTL_SECONDS)
        if not isinstance(ttl, int) or isinstance(ttl, bool):
            ttl = DEFAULT_MEDIA_TOKEN_TTL_SECONDS
        ttl = max(60, min(ttl, MAX_MEDIA_TOKEN_TTL_SECONDS))
        now = int(time.time())
        claims = {
            "iss": self.livekit_api_key,
            "sub": identity,
            "name": display_name,
            "nbf": now - 5,
            "iat": now,
            "exp": now + ttl,
            "video": {
                "roomJoin": True,
                "room": external_room,
                "canPublish": can_publish,
                "canSubscribe": can_subscribe,
                "canPublishData": can_publish_data,
                "canPublishSources": sources,
            },
        }
        token = sign_hs256_jwt(claims, self.livekit_api_secret)
        return {
            "token": token,
            "url": self.sfu_endpoint,
            "roomName": external_room,
            "identity": identity,
            "relayName": self.display_name,
            "source": "relay",
        }

    def update_livekit_permissions(self, payload: dict[str, Any],
                                   signs_bare_names: bool = False) -> dict[str, Any]:
        """Change what one participant may do in a room.

        For each mute the Wabi server sends one job per device and one for the bare
        account name, 'user:42' (its api/media_permissions.rs). Today's server signs
        join tokens for devices only, so nobody can be in the room under the bare
        name and that job is done. Taken for a failure it is tried three times, and
        a join token behind it then waits longer than the server does.

        Every other absent participant is a failure, so that the job is tried again:
        a device can still join with a token from before the mute. That holds for the
        bare name too when this Wabi server has signed one (signs_bare_names), as
        older servers do.
        """
        self.ensure_token_signing_ready()
        if self.provider != "livekit":
            raise ControllerError("participant permissions require a LiveKit node")
        room = payload.get("externalRoomName")
        identity = payload.get("identity")
        if not isinstance(room, str) or not room or len(room) > 512:
            raise ControllerError("permission update missing room")
        if not isinstance(identity, str) or not identity or len(identity) > 256:
            raise ControllerError("permission update missing identity")
        grants = payload.get("grants")
        if not isinstance(grants, dict) or any(
            type(grants.get(key)) is not bool
            for key in ("canPublish", "canSubscribe", "canPublishData")
        ):
            raise ControllerError("permission update requires explicit boolean grants")
        sources = grants.get("canPublishSources")
        allowed = {"camera", "microphone", "screen_share", "screen_share_audio"}
        if not isinstance(sources, list) or any(
            not isinstance(source, str) or source not in allowed for source in sources
        ):
            raise ControllerError("permission update has invalid track sources")
        permission = {
            "canPublish": grants["canPublish"],
            "canSubscribe": grants["canSubscribe"],
            "canPublishData": grants["canPublishData"],
            "canPublishSources": [source.upper() for source in sources]
            if grants["canPublish"] else [],
        }
        result = self.livekit_room_service("UpdateParticipant",
            {"room": room, "identity": identity, "permission": permission}, room)
        if result is None:
            if _is_bare_account(identity) and not signs_bare_names:
                return {"updated": False, "notPresent": True, "identity": identity, "roomName": room}
            raise ControllerError("the participant is not in the LiveKit room; "
                                  "they may still join with an earlier token")
        if not isinstance(result, dict) or result.get("identity") != identity:
            raise ControllerError("LiveKit permission response identity mismatch")
        return {"updated": True, "identity": identity, "roomName": room}

    def livekit_room_service(self, method: str, body: dict[str, Any],
                             room: str | None) -> dict[str, Any] | None:
        """Call one LiveKit RoomService method with a 60-second admin token.

        `room` names the one room a roomAdmin token is signed for. None asks for
        roomList (ListRooms), which can see every room on the server. LiveKit's
        own not_found (HTTP 404 with that code in the body) means "already gone"
        and comes back as None. Every other error raises ControllerError, also a
        404 for a method or a path LiveKit does not serve. The error holds the
        status and nothing of the body, because it is sent to the Wabi server.

        The job cannot choose an endpoint. Never replay these credentials to
        redirects or an ambient proxy, and bound the provider response. The
        answer shapes were captured from LiveKit's generated RoomService at
        livekit/protocol 17c16cf496fd, the commit livekit-server v1.13.6 pins;
        no running LiveKit server was tried. The caller must treat anything
        unexpected as "remove nobody".
        """
        self.ensure_token_signing_ready()
        if self.provider != "livekit":
            raise ControllerError("LiveKit room service requires a LiveKit node")
        endpoint = urlsplit(self.sfu_endpoint)
        if endpoint.username or endpoint.password or endpoint.query or endpoint.fragment or not endpoint.hostname:
            raise ControllerError("LiveKit endpoint must be a configured clean URL")
        scheme = {"wss": "https", "ws": "http", "https": "https", "http": "http"}.get(endpoint.scheme)
        if scheme is None:
            raise ControllerError("LiveKit endpoint has unsupported scheme")
        url = urlunsplit((scheme, endpoint.netloc, endpoint.path.rstrip("/") +
            f"/twirp/livekit.RoomService/{method}", "", ""))
        now = int(time.time())
        grant = {"roomAdmin": True, "room": room} if room is not None else {"roomList": True}
        token = sign_hs256_jwt({
            "iss": self.livekit_api_key, "nbf": now - 5, "iat": now,
            "exp": now + 60, "video": grant,
        }, self.livekit_api_secret)
        request = Request(url, data=json.dumps(body, separators=(",", ":")).encode(),
            headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"},
            method="POST")
        limit = MAX_LIST_RESPONSE_BYTES if method == "ListParticipants" else MAX_PERMISSION_RESPONSE_BYTES
        opener = build_opener(ProxyHandler({}), NoCredentialRedirects())
        try:
            with opener.open(request, timeout=LIVEKIT_TIMEOUT_SECONDS) as response:
                raw = response.read(limit + 1)
        except HTTPError as exc:
            with exc:
                gone = exc.code == 404 and _says_not_found(exc)
            if gone:
                return None
            raise ControllerError(f"LiveKit {method} failed (HTTP {exc.code})") from exc
        except (URLError, OSError, HTTPException) as exc:
            # HTTPException: a broken status line or a cut-off body.
            raise ControllerError(f"LiveKit {method} failed") from exc
        if len(raw) > limit:
            raise AnswerTooLargeError(f"LiveKit {method} response too large")
        if not raw.strip():
            # An empty 200 is a successful empty message (RemoveParticipant).
            return {}
        try:
            result = json.loads(raw)
        except (ValueError, UnicodeDecodeError) as exc:
            raise ControllerError(f"invalid LiveKit {method} response") from exc
        if not isinstance(result, dict):
            raise ControllerError(f"invalid LiveKit {method} response")
        return result


def _says_not_found(answer: Any) -> bool:
    """Whether a 404 is LiveKit's own not_found.

    LiveKit sends {"code":"not_found",...} for somebody who has gone,
    {"code":"bad_route",...} for a method it does not have, and plain text for a
    path it does not serve (livekit/livekit v1.13.6 pkg/service/errors.go and
    server.go; livekit/protocol 17c16cf496fd livekit/livekit_room.twirp.go). A
    proxy in front of it may send a 404 of its own.
    """
    try:
        body = json.loads(answer.read(4096))
    except (OSError, HTTPException, ValueError):
        return False
    return isinstance(body, dict) and body.get("code") == "not_found"


def _is_bare_account(identity: str) -> bool:
    """Whether this is an account without a device, such as 'user:42'."""
    number = identity.removeprefix("user:")
    return identity.startswith("user:") and number.isascii() and number.isdigit()


def _refuse_shape(condition: bool, message: str) -> None:
    if condition:
        raise ControllerError(message)


def _refuse_future(cutoff_seconds: int, field: str, unit: str) -> None:
    """Refuse a cut-off that has not come yet, such as a time in the wrong unit.

    Everybody has joined before such a cut-off, so it would remove people who
    joined after the ban or sign-out, and a release would silence later bans.
    """
    _refuse_shape(cutoff_seconds > int(time.time()) + CLOCK_DIFFERENCE_SECONDS,
                  f"{field} is in the future: send unix {unit}, and check the clocks of the "
                  "Wabi server and the Media Node")


def _hex_tag(value: Any) -> str:
    if not isinstance(value, str) or len(value) != SIGN_IN_TAG_HEX:
        raise ControllerError("signInTags must be 16 hex characters each")
    if any(character not in "0123456789abcdefABCDEF" for character in value):
        raise ControllerError("signInTags must be 16 hex characters each")
    return value.lower()


def _account_prefix(value: Any) -> str:
    """A whole account, never a prefix of one: 'user:42:' matches user:42:… only.

    The trailing colon is what keeps 'user:4:' away from 'user:42:…'.
    """
    text = value if isinstance(value, str) else ""
    digits = text.removeprefix("user:").removesuffix(":")
    # isdigit() alone also accepts digits of other scripts.
    if not text.startswith("user:") or not text.endswith(":") \
            or not (digits.isascii() and digits.isdigit()) or len(digits) > 20:
        raise ControllerError("accountPrefixes must look like 'user:<number>:'")
    return text


def validate_removal_payload(payload: dict[str, Any]) -> dict[str, Any]:
    """Read a remove_participants job (a sign-out or a ban from the server),
    refusing anything unexpected first.

    Every field is checked before a single request is made, because a job that
    is half understood could remove the wrong people. Unknown extra fields are
    refused too: the server that sends this is the only writer, so an unknown
    field means the two sides disagree about what will be removed. Inside a room
    entry only tenantNamespace, roomId and externalRoomName are read, and other
    keys are ignored, so a server may send its whole room object.

    cutoffAt and rooms are required. A missing list is an empty one: without
    keepSignInTags no sign-in is kept.
    """
    known = {"operation", "assignedNodeId", "cutoffAt", "rooms", "signInTags",
             "accountPrefixes", "everyone", "identities", "keepSignInTags"}
    unexpected = set(payload) - known
    _refuse_shape(bool(unexpected), "remove_participants job has unknown fields")

    cutoff = payload.get("cutoffAt")
    _refuse_shape(not isinstance(cutoff, int) or isinstance(cutoff, bool)
                  or cutoff <= 0, "remove_participants job needs a unix cutoffAt")
    _refuse_future(cutoff, "cutoffAt", "seconds")

    rooms = payload.get("rooms")
    _refuse_shape(not isinstance(rooms, list) or not rooms, "remove_participants job needs rooms")
    _refuse_shape(len(rooms) > MAX_REMOVAL_ROOMS, "remove_participants job names too many rooms")
    clean_rooms = []
    for room in rooms:
        _refuse_shape(not isinstance(room, dict), "each room must be an object")
        clean_rooms.append(room)

    def tag_list(name: str) -> list[str]:
        values = payload.get(name, [])
        _refuse_shape(not isinstance(values, list) or len(values) > MAX_REMOVAL_TAGS,
                      f"{name} must be a list of at most {MAX_REMOVAL_TAGS}")
        return [_hex_tag(value) for value in values]

    sign_in_tags = tag_list("signInTags")
    keep_sign_in_tags = tag_list("keepSignInTags")

    prefixes = payload.get("accountPrefixes", [])
    _refuse_shape(not isinstance(prefixes, list) or len(prefixes) > MAX_REMOVAL_TAGS,
                  f"accountPrefixes must be a list of at most {MAX_REMOVAL_TAGS}")
    prefixes = [_account_prefix(value) for value in prefixes]

    everyone = payload.get("everyone", False)
    _refuse_shape(type(everyone) is not bool, "everyone must be true or false")

    identities = payload.get("identities", [])
    _refuse_shape(not isinstance(identities, list) or len(identities) > MAX_REMOVAL_IDENTITIES,
                  f"identities must be a list of at most {MAX_REMOVAL_IDENTITIES}")
    for identity in identities:
        _refuse_shape(not isinstance(identity, str) or not identity.startswith("user:")
                      or len(identity) > 256, "identities must start 'user:' and be at most 256 characters")

    return {"cutoffAt": cutoff, "rooms": clean_rooms, "signInTags": set(sign_in_tags),
            "accountPrefixes": tuple(prefixes), "everyone": everyone,
            "identities": set(identities), "keepSignInTags": set(keep_sign_in_tags)}


def validate_room_removal_payload(payload: dict[str, Any]) -> dict[str, Any]:
    """Read a remove_room_participants job (a kick or a channel ban), refusing
    anything unexpected before a single request.

    L1 (a): a voice kick or a channel ban also takes the person out of that one
    LiveKit room. Unlike the s1 job this names one whole account, because that
    is what a kick or a ban is about, and a 'release' lifts the watch again.

    Every field but assignedNodeId is required; identities is [] when there is
    none. A room entry is read as in validate_removal_payload.
    """
    known = {"operation", "assignedNodeId", "mode", "cutoffAtMs", "rooms",
             "accountPrefix", "identities"}
    _refuse_shape(bool(set(payload) - known), "remove_room_participants job has unknown fields")

    mode = payload.get("mode")
    _refuse_shape(not isinstance(mode, str) or mode not in {"kick", "ban", "release"},
                  "remove_room_participants mode must be kick, ban or release")

    cutoff = payload.get("cutoffAtMs")
    _refuse_shape(not isinstance(cutoff, int) or isinstance(cutoff, bool) or cutoff <= 0,
                  "remove_room_participants job needs a unix cutoffAtMs")
    # Whole seconds: dividing a very large integer into a float would raise.
    _refuse_future(cutoff // 1000, "cutoffAtMs", "milliseconds")
    # The opposite mistake. A present time in seconds reads as January 1970: nobody
    # joined before it and it ends no ban, and the job would still be reported done.
    _refuse_shape(1_000_000_000 <= cutoff <= int(time.time()) + CLOCK_DIFFERENCE_SECONDS,
                  "cutoffAtMs looks like seconds: send unix milliseconds")

    prefix = _account_prefix(payload.get("accountPrefix"))

    rooms = payload.get("rooms")
    _refuse_shape(not isinstance(rooms, list) or not rooms or len(rooms) > MAX_REMOVAL_ROOMS,
                  "remove_room_participants job needs 1 to 64 rooms")
    for room in rooms:
        _refuse_shape(not isinstance(room, dict), "each room must be an object")

    identities = payload.get("identities")
    _refuse_shape(not isinstance(identities, list) or len(identities) > MAX_REMOVAL_IDENTITIES,
                  f"identities must be a list of at most {MAX_REMOVAL_IDENTITIES}")
    for identity in identities:
        # A device of another account is never named here: a kick or ban is
        # about one whole account and must not reach past it.
        _refuse_shape(not isinstance(identity, str) or not identity.startswith(prefix)
                      or len(identity) > 256,
                      "identities must start with the account prefix and be at most 256 characters")
    if mode == "release":
        _refuse_shape(bool(identities), "a release names no identities")
    return {"mode": mode, "cutoffAtMs": cutoff, "rooms": rooms,
            "accountPrefix": prefix, "identities": list(identities)}


def _sign_in_tag(identity: str) -> str:
    """The sign-in tag inside a LiveKit identity, lowercased, or "".

    Identities carry ':signin:<16 hex>:' between the account and the device (the
    server writes them). Only that exact segment counts: a device id that merely
    happens to be 16 hex characters must not match rule (ii) and take someone
    out of a call.
    """
    marker = ":signin:"
    start = identity.find(marker)
    if start < 0:
        return ""
    tag = identity[start + len(marker):start + len(marker) + SIGN_IN_TAG_HEX]
    after = identity[start + len(marker) + SIGN_IN_TAG_HEX:start + len(marker) + SIGN_IN_TAG_HEX + 1]
    if len(tag) != SIGN_IN_TAG_HEX or after != ":":
        return ""
    if any(character not in "0123456789abcdefABCDEF" for character in tag):
        return ""
    return tag.lower()


class Target(NamedTuple):
    """One kick, ban or sign-out that still holds in one room."""
    cutoff_ms: int  # when the Wabi server published it, unix milliseconds
    until: int  # when the node stops watching, unix seconds
    account: str = ""  # the account a kick or a ban is about, 'user:42:'
    keep: frozenset[str] = frozenset()  # the sign-in tags a sign-out leaves alone


# A watch holds names and rules, and they never share one text form: an exact
# identity is a string, a rule is ('sign-in', tag), ('account', 'user:42:') or
# ('everyone', ''). A job may name the identity 'user:42:' or 'user:', and as plain
# text that name would mean the whole account, or everyone.
WatchKey = Union[str, tuple[str, str]]


def _target_keys(identity: str) -> list[WatchKey]:
    """The only keys that can reach one identity: itself, its sign-in, its own
    account, and everyone.

    Looked up, never scanned by prefix, so user:4 can never reach user:42. The
    bare 'user:42' an older server signed belongs to the account too. 'Everyone'
    means every Wabi account, so it does not reach a recorder.
    """
    keys: list[WatchKey] = [identity]
    tag = _sign_in_tag(identity)
    if tag:
        keys.append(("sign-in", tag))
    kind, colon, rest = identity.partition(":")
    number = rest.partition(":")[0]
    if kind == "user" and number.isascii() and number.isdigit():
        keys.append(("account", f"user:{number}:"))
    if kind == "user" and colon:
        keys.append(("everyone", ""))
    return keys


class Marks(dict[str, dict[str, tuple[int, int]]]):
    """What Wabi said about one room's accounts or devices, {room: {key: mark}}.

    A mark is the time Wabi gave, in unix milliseconds, and when this node recorded
    it. `lost` is, for each room, the newest time in a mark that was dropped because
    the room held too many: only a cut-off before that time can miss it, and only
    in that room.
    """

    def __init__(self) -> None:
        super().__init__()
        self.lost: dict[str, int] = {}


class RemovalReport(NamedTuple):
    """What report_job sends for one removal job."""
    success: bool
    result: dict[str, Any] | None = None  # counts only
    error: str | None = None


def _joined_at_ms(person: dict[str, Any]) -> int | None:
    """When a participant joined, in unix milliseconds, or None when unknown.

    LiveKit sends joined_at in seconds and joined_at_ms in milliseconds, each as
    a string, and "0" for a time it did not set (livekit/protocol 17c16cf496fd,
    the commit livekit-server v1.13.6 pins: ParticipantInfo in
    protobufs/livekit_models.proto and the JSON options in
    livekit/livekit_room.twirp.go). The lowerCamelCase names are read too. An
    unknown time is never a reason to remove somebody.
    """
    for key, unit in (("joined_at_ms", 1), ("joinedAtMs", 1), ("joined_at", 1000), ("joinedAt", 1000)):
        value = person.get(key)
        if isinstance(value, str) and value.isascii() and value.isdigit() and len(value) <= 20:
            value = int(value)
        if isinstance(value, int) and not isinstance(value, bool) and value > 0:
            return value * unit
    return None


# What Rust's str::trim() removes (Unicode White_Space). Python's strip() also
# removes U+001C to U+001F; the server keeps those four and turns them into
# dashes, which count toward the 48-character cut.
RUST_WHITESPACE = (
    "\t\n\x0b\x0c\r \x85\xa0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006"
    "\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000"
)


def normalize_tenant_namespace(value: str) -> str:
    """Keep backend-visible tenant identifiers opaque and safe for room names.

    Ported by reading core/crates/wabi-server/src/media/mod.rs:318-337; nothing
    here runs the Rust. Leading and trailing White_Space is trimmed as Rust's
    trim() does. ASCII letters and digits become lowercase, a dash or underscore
    is kept, anything else becomes a dash, the result is cut to 48 characters and
    stripped of dashes at both ends, and an empty result becomes "tenant".
    """
    mapped = "".join(
        char.lower() if char.isascii() and char.isalnum()
        else char if char in "-_"
        else "-"
        for char in value.strip(RUST_WHITESPACE)
    )[:48]
    return mapped.strip("-") or "tenant"


def expected_room_name(tenant_namespace: str, room_id: str) -> str:
    """The only room name this node may act on for that community (mod.rs:341-349)."""
    return f"wabi-{normalize_tenant_namespace(tenant_namespace)}-{room_id}"


ROOM_ID_PREFIX = "room-"


def is_server_room_id(room_id: str) -> bool:
    """Whether a roomId is 'room-' plus something that holds no second 'room-'.

    The server writes room-<uuid> (media/mod.rs:307-309). A room name is
    wabi-<tenant>-<roomId> and a tenant may hold dashes, so a free roomId could
    carry the tail of another community's tenant and rebuild that community's
    room name. An id of this form cannot: if two different tenants built one
    name, the longer id would end in '-' plus the other id, and that id's own
    'room-' would be a second one.
    """
    rest = room_id[len(ROOM_ID_PREFIX):]
    return room_id.startswith(ROOM_ID_PREFIX) and bool(rest) and ROOM_ID_PREFIX not in rest


# Sent to the refused Wabi server and shown in its log, so it names no community,
# no room and no local path. handle_job cuts an error at 500 characters.
OTHER_COMMUNITY_REFUSAL = (
    "this pairing is bound to another community. If the Wabi server lost its media room file and "
    "has a new community id, the node operator stops the node, runs it once with "
    "--clear-community and this Authority's address, and starts it again "
    "(docs/deployment/SHARED_MEDIA_NODE_SETUP.md, section 4a)"
)
# Does not say which server is the wrong one: the node cannot know. The holder's
# address goes to the node's own log only.
SHARED_COMMUNITY_REFUSAL = (
    "another pairing on this Media Node already holds the community this job names, so the job "
    "is refused. The node operator can see which pairing in the node log "
    "(docs/deployment/SHARED_MEDIA_NODE_SETUP.md, section 4a)"
)

PAIR_AGAIN_GUIDE = "docs/deployment/SHARED_MEDIA_NODE_SETUP.md, section 4b"


def saved_tenant(pairing: Any) -> str | None:
    """The community a pairings.json entry is bound to, or None when unbound.

    Only a non-empty string binds. An emptied value, a value of another type and
    an entry that is not an object all mean that no community is saved.
    """
    value = pairing.get("tenantNamespace") if isinstance(pairing, dict) else None
    return value if isinstance(value, str) and value else None


class PairingStore:
    def __init__(self, path: Path):
        self.path = path
        self._lock = threading.Lock()
        self.data = self._load()

    def _load(self) -> dict[str, Any]:
        if not self.path.exists():
            return {
                "version": STATE_VERSION,
                "physicalPublicKey": f"wabi-media-{secrets.token_hex(32)}",
                "pairings": {},
            }
        try:
            value = json.loads(self.path.read_text(encoding="utf-8"))
        except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise ControllerError(f"cannot read pairing state {self.path}: {exc}") from exc
        if not isinstance(value, dict) or not isinstance(value.get("pairings"), dict):
            raise ControllerError(f"invalid pairing state in {self.path}")
        value.setdefault("version", STATE_VERSION)
        value.setdefault("physicalPublicKey", f"wabi-media-{secrets.token_hex(32)}")
        return value

    @property
    def physical_public_key(self) -> str:
        return str(self.data["physicalPublicKey"])

    def get(self, authority_url: str) -> dict[str, Any] | None:
        with self._lock:
            value = self.data["pairings"].get(authority_url)
            return dict(value) if isinstance(value, dict) else None

    def put(self, authority_url: str, pairing: dict[str, Any]) -> None:
        with self._lock:
            self.data["pairings"][authority_url] = pairing
            atomic_write_private_json(self.path, self.data)

    def bind_tenant(self, authority_url: str, pairing: dict[str, Any],
                    tenant: str) -> tuple[str | None, str | None]:
        """Save the community one pairing serves, as (holder, failure).

        holder is the Authority URL of another pairing that already has this
        community; nothing changes then. The check and the write share one lock,
        so two pairings binding at once cannot both win. failure is the class
        name of a failed write, never its text, which holds the path. The entry
        then stays in memory, so a later write saves it.
        """
        wanted = normalize_tenant_namespace(tenant)
        with self._lock:
            for other_url, other in self.data["pairings"].items():
                held = saved_tenant(other)
                if other_url != authority_url and held is not None \
                        and normalize_tenant_namespace(held) == wanted:
                    return other_url, None
            self.data["pairings"][authority_url] = dict(pairing, tenantNamespace=tenant)
            try:
                atomic_write_private_json(self.path, self.data)
            except OSError as exc:
                return None, type(exc).__name__
            return None, None

    def shared_tenants(self) -> list[tuple[str, str]]:
        """Pairs of Authority URLs that are saved with the same community."""
        first_with: dict[str, str] = {}
        pairs: list[tuple[str, str]] = []
        with self._lock:
            for url in sorted(self.data["pairings"]):
                held = saved_tenant(self.data["pairings"][url])
                if held is None:
                    continue
                first = first_with.setdefault(normalize_tenant_namespace(held), url)
                if first != url:
                    pairs.append((first, url))
        return pairs

    def clear_tenant(self, authority_url: str) -> bool:
        """Forget one pairing's community and nothing else; False if none was saved."""
        with self._lock:
            entry = self.data["pairings"].get(authority_url)
            if not isinstance(entry, dict):
                raise ControllerError(f"no saved pairing for {authority_url}")
            if "tenantNamespace" not in entry:
                return False
            self.data["pairings"][authority_url] = {
                key: value for key, value in entry.items() if key != "tenantNamespace"}
            atomic_write_private_json(self.path, self.data)
            return True

    def forget(self, authority_url: str) -> bool:
        """Remove one pairing with its node secret and its community; always True."""
        with self._lock:
            if authority_url not in self.data["pairings"]:
                raise ControllerError(f"no saved pairing for {authority_url}")
            del self.data["pairings"][authority_url]
            atomic_write_private_json(self.path, self.data)
            return True


class AuthoritySession:
    def __init__(
        self,
        authority_config: dict[str, Any],
        pairing: dict[str, Any],
        profile: MediaProfile,
        stop: threading.Event,
        store: "PairingStore | None" = None,
    ):
        self.config = authority_config
        self.pairing = pairing
        # Where a first-use community binding is saved. None in tests, which
        # binds in memory only and never writes a file.
        self.store = store
        self._bound_tenant: str | None = None
        # The main loop and the removal worker can both bring the first job.
        self._bind_lock = threading.Lock()
        self._binding_unsaved = False
        # Whether this Wabi server had a join token signed for a bare 'user:42'.
        self._signs_bare_names = False
        self.profile = profile
        self.stop = stop
        # s1-node-removes-livekit-participants. Removals run on their own
        # worker so a slow LiveKit call never holds up a join token.
        self._removal_jobs: "queue.Queue[tuple[str, dict[str, Any]]]" = queue.Queue(MAX_QUEUED_REMOVALS)
        self._removal_worker: threading.Thread | None = None
        self._running_removal: str | None = None  # the worker's job, until it is reported
        # Results the Wabi server did not take, by job id, the oldest first. While
        # this node is online the server never hands out a Running job again
        # (core/crates/wabi-server/src/jobs/mod.rs, reap_stale_jobs), so a result
        # that got lost has to be sent again. All of it is in memory: after a killed
        # process or a power cut, the jobs it had claimed stay Running there.
        self._kept_reports: dict[str, RemovalReport] = {}
        self._kept_retry_at = 0.0  # time.monotonic(); not before that after a failure
        self._report_lock = threading.Lock()
        # What a sign-out, a channel ban or a kick still holds in each room, as
        # {room: {key: Target}}. Accounts and sign-ins are keys, because LiveKit
        # hands every connected device a join token of its own, which no job can
        # list: a device that is away when the job runs comes back with it, and
        # only the account or the sign-in in its name tells that it is meant. One
        # lock: the main loop, the worker and the watch thread all use these maps.
        # It is never held during a call to LiveKit or the Wabi server.
        self._sign_out_watch: dict[str, dict[WatchKey, Target]] = {}
        self._ban_watch: dict[str, dict[WatchKey, Target]] = {}
        self._kick_watch: dict[str, dict[WatchKey, Target]] = {}
        # The watch pass asks them in this order and stops at the first that says
        # remove. The kick is last: it alone never goes on for longer, and would
        # hide a return from the other two.
        self._watches = {"sign-out": self._sign_out_watch, "ban": self._ban_watch,
                         "kick": self._kick_watch}
        # What Wabi said since: by account for a lifted ban, by identity for a
        # device it let in. A mark expires by the time this node recorded it, never
        # by the time the job chose, or a stale cut-off would erase a release.
        self._release_marks = Marks()
        self._mint_marks = Marks()
        self._marks_swept_at = 0
        # From which cut-off on this process has seen every admission (sign-out and
        # kick) or every release (ban). A process that ran before this one may have
        # seen others, and the two clocks may differ. This assumes one node process
        # per pairing: two of them would each see only some of the join tokens.
        started_ms = (int(time.time()) + CLOCK_DIFFERENCE_SECONDS) * 1000
        self._known_since_ms = dict.fromkeys(self._watches, started_ms)
        self._room_lock = threading.Lock()
        self.url = normalize_base_url(str(pairing["authorityUrl"]))
        self.node_id = str(pairing["nodeId"])
        self.node_secret = str(pairing["nodeSecret"])
        self.label = str(authority_config.get("name") or self.url)

    @property
    def node_headers(self) -> dict[str, str]:
        return {"x-wabi-node-secret": self.node_secret}

    def heartbeat(self) -> None:
        body = {
            "load": {},
            "reachability": "public_reachable",
            "endpoint": self.profile.sfu_endpoint,
            "capabilities": ["media_relay"],
            "lanReachableAt": None,
        }
        http_json(
            "POST",
            f"{self.url}/api/nodes/{quote(self.node_id, safe='')}/heartbeat",
            body,
            self.node_headers,
        )

    def advertise(self) -> None:
        http_json(
            "POST",
            f"{self.url}/api/nodes/{quote(self.node_id, safe='')}/media-advertisement",
            self.profile.advertisement(),
            self.node_headers,
        )

    def claim_job(self) -> dict[str, Any] | None:
        return http_json(
            "POST",
            f"{self.url}/api/jobs/claim",
            {
                "nodeId": self.node_id,
                "nodeSecret": self.node_secret,
                "capabilities": ["media_relay"],
            },
            allow_no_content=True,
        )

    def report_job(
        self,
        job_id: str,
        success: bool,
        result_payload: dict[str, Any] | None = None,
        error_message: str | None = None,
    ) -> None:
        http_json(
            "POST",
            f"{self.url}/api/jobs/{quote(job_id, safe='')}/result",
            {
                "nodeId": self.node_id,
                "nodeSecret": self.node_secret,
                "success": success,
                "resultPayload": result_payload,
                "errorMessage": error_message,
            },
            timeout=STOP_REPORT_TIMEOUT_SECONDS if self.stop.is_set() else DEFAULT_TIMEOUT_SECONDS,
        )

    def _validate_target(self, payload: dict[str, Any]) -> None:
        assigned = payload.get("assignedNodeId")
        if assigned is not None and assigned != self.node_id:
            raise ControllerError("media_relay job is targeted at a different node")

    def _require_own_room(self, payload: dict[str, Any], room: str) -> None:
        """Refuse a room that does not belong to the community that paired this node.

        A node may be shared by several Wabi servers. The server builds room
        names as wabi-<tenant>-<roomId>, so a job naming another community's
        tenant is one this node must not sign for or act in. The roomId must have
        the form the server writes, room-<id>: anything freer could carry part of
        another community's tenant and rebuild its room name. The first community
        seen is saved in the pairing, and a later, different one is refused: the
        node operator clears it with --clear-community while the node is stopped.
        Refusals name the Authority, never the room, which may identify someone.
        """
        tenant = payload.get("tenantNamespace")
        room_id = payload.get("roomId")
        if not isinstance(tenant, str) or not tenant:
            raise RoomOwnershipError("media_relay job missing tenantNamespace")
        if not isinstance(room_id, str) or not room_id:
            raise RoomOwnershipError("media_relay job missing roomId")
        if not is_server_room_id(room_id):
            raise RoomOwnershipError(
                f"{self.label}: the job's roomId is not of the form room-<id>, so this node "
                "cannot tell which community the room belongs to")
        if room != expected_room_name(tenant, room_id):
            raise RoomOwnershipError(f"{self.label}: room does not belong to this Authority")
        self._bind_tenant(tenant)

    def _bind_tenant(self, tenant: str) -> None:
        """Save the community on first use; refuse a different one afterwards.

        A community that another pairing on this node holds is refused too, and
        this pairing then stays unbound, so its own community can still bind.
        A save that fails does not fail the job, or a full disk would refuse
        every call. The community is held in memory and the next job saves again.
        """
        with self._bind_lock:
            saved = saved_tenant(self.pairing) or self._bound_tenant
            if saved is not None and saved != tenant:
                raise RoomOwnershipError(f"{self.label}: {OTHER_COMMUNITY_REFUSAL}")
            if saved is not None and not self._binding_unsaved:
                return
            if self.store is not None:
                holder, failure = self.store.bind_tenant(self.url, self.pairing, tenant)
                if holder is not None:
                    log(f"{self.label}: refused: {self.url} named a community that the pairing for "
                        f"{holder} already holds; see docs/deployment/SHARED_MEDIA_NODE_SETUP.md, "
                        "section 4a")
                    raise RoomOwnershipError(f"{self.label}: {SHARED_COMMUNITY_REFUSAL}")
                if failure is None:
                    log(f"{self.label}: this pairing's community is saved in pairings.json")
                elif not self._binding_unsaved:
                    log(f"{self.label}: could not save this pairing's community to pairings.json "
                        f"({failure}); it is held in memory and saving is tried again with the next job")
                self._binding_unsaved = failure is not None
            self.pairing["tenantNamespace"] = tenant
            self._bound_tenant = tenant

    def activate_room(self, payload: dict[str, Any]) -> dict[str, Any]:
        self._validate_target(payload)
        room_id = payload.get("roomId")
        if not isinstance(room_id, str) or not room_id:
            raise ControllerError("activate_room job missing roomId")
        tenant = payload.get("tenantNamespace")
        external_room = payload.get("externalRoomName")
        if not isinstance(external_room, str) or not external_room:
            external_room = room_id  # legacy transition only
        else:
            self._require_own_room(payload, external_room)

        http_json(
            "POST",
            f"{self.url}/api/media/rooms/{quote(room_id, safe='')}/active",
            {
                "nodeId": self.node_id,
                "sfuEndpoint": self.profile.sfu_endpoint,
            },
            self.node_headers,
        )
        return {
            "acknowledged": True,
            "roomId": room_id,
            "tenantNamespace": tenant,
            "externalRoomName": external_room,
            "provider": self.profile.provider,
            "sfuEndpoint": self.profile.sfu_endpoint,
        }

    def mint_token(self, payload: dict[str, Any]) -> dict[str, Any]:
        self._validate_target(payload)
        self._require_own_room(payload, payload.get("externalRoomName"))
        result = self.profile.mint_livekit_token(payload)
        self._signs_bare_names |= _is_bare_account(payload["identity"])
        # A join token Wabi signed after a kick's cut-off means Wabi let this
        # device back in; the result itself never changes.
        self.note_admitted(payload)
        return result

    def update_participant_permissions(self, payload: dict[str, Any]) -> dict[str, Any]:
        self._validate_target(payload)
        self._require_own_room(payload, payload.get("externalRoomName"))
        return self.profile.update_livekit_permissions(payload, self._signs_bare_names)

    def remove_room_participants(self, payload: dict[str, Any]) -> dict[str, Any]:
        """A kick or a channel ban takes one account out of the named rooms and
        keeps its devices out for an hour, or a release lifts that account's bans.
        A ban goes on longer for a device that keeps coming back.

        A kick and a ban run on the same worker and queue as the s1 removal, so a
        slow LiveKit call never holds up a join token. A release asks LiveKit
        nothing and is carried out when it is claimed (dispatch_job), beside the
        worker. Counts only are returned and logged.
        """
        self._validate_target(payload)
        job = validate_room_removal_payload(payload)
        for room in job["rooms"]:
            self._require_own_room(room, room.get("externalRoomName"))
        names = [room["externalRoomName"] for room in job["rooms"]]
        mode, cutoff, account = job["mode"], job["cutoffAtMs"], job["accountPrefix"]

        counts: Counter[str] = Counter()
        if mode == "release":
            # Make no LiveKit request: a release only forgets, it never removes.
            self._release_rooms(names, account, cutoff)
            log(f"{self.label}: released the ban watch for one account in {len(names)} rooms")
        else:
            rooms = [name for name in names
                     if mode == "kick" or not self._released(name, account, cutoff)]
            counts["skippedReleased"] = len(names) - len(rooms)
            target = Target(cutoff, int(time.time()) + WATCH_SECONDS, account)
            self._remove_and_watch(
                mode, rooms, dict.fromkeys([("account", account), *job["identities"]], target), counts)
        return {key: counts[key] for key in (
            "removed", "notPresent", "roomsChecked", "skippedReleased", "skippedAdmitted")}

    def _remove_and_watch(self, kind: str, rooms: list[str], targets: dict[WatchKey, Target],
                          counts: Counter[str]) -> None:
        """The pass every removal job makes: watch, then list and remove."""
        # Every room, live or not, and before LiveKit is asked anything: the
        # job stops at the first room that fails, and the watch pass then
        # still reaches the others. A device can also join in between.
        self._watch_targets(kind, rooms, targets)
        live = self._live_rooms()
        for name in rooms:
            if live is None or name in live:
                counts["roomsChecked"] += 1
                try:
                    people = self._participants(name)
                except AnswerTooLargeError as exc:
                    # One person in the room can cause this. It must not save the
                    # devices the job names, but nobody else can be found.
                    for key in targets:
                        if isinstance(key, str):
                            self._remove_if_due(name, {"identity": key}, counts, (kind, targets), listed=False)
                    raise ControllerError(f"{exc}; only devices named in the job could be removed "
                                          "from that room") from exc
                for person in people:
                    self._remove_if_due(name, person, counts, (kind, targets))
        # How many people the pass could not place; never who.
        for key, why in (("skippedNoJoinTime", "with no readable join time"),
                         ("skippedNoSignIn", "whose identity names no sign-in")):
            if counts[key]:
                log(f"{self.label}: removal pass skipped {counts[key]} participants {why}")

    def _remove_if_due(self, room: str, person: Any, counts: Counter[str],
                       job: tuple[str, dict[WatchKey, Target]] | None = None,
                       listed: bool = True) -> None:
        """Remove one participant if this job, or else a watch, says so.

        listed is False for a name tried without knowing whether it is there.
        """
        identity = person.get("identity") if isinstance(person, dict) else None
        if not isinstance(identity, str) or not identity:
            return
        kind, target, skipped = self._verdict(room, identity, _joined_at_ms(person), job, listed)
        if target is None:
            if skipped:
                counts[skipped] += 1
            return
        # Watched by its name from here on, because the account rule may later
        # need a join time it does not need now. Before the call, so that this
        # also holds when the call fails.
        self._watch_targets(kind, [room], {identity: target})
        gone = self._remove_one(room, identity) is None
        counts["notPresent" if gone else "removed"] += 1
        if not listed and not gone:
            # Only now it is known that the device was there: keep its watch going.
            self._verdict(room, identity, None, None)

    def _verdict(self, room: str, identity: str, joined_ms: int | None,
                 job: tuple[str, dict[WatchKey, Target]] | None, listed: bool = True,
                 ) -> tuple[str, Target | None, str]:
        """Whether to remove somebody: (kind, target, "") or ("", None, why not).

        Asked immediately before each removal, by a job for its own targets and by
        the watch pass (job is None) for what the watches hold at that moment.

        A sign-in that a sign-out keeps, a ban that was lifted since, and a kick or
        a sign-out after which Wabi let this device back in, never remove. Otherwise
        a name in the job is enough. So is an ended sign-in, whatever Wabi admitted:
        a token job that was already waiting when it ended must not undo that.

        The account and everyone rules need more. With a sign-in to keep, they skip
        a device whose identity names none, because it may be that one. And they
        must know that the person did not come back through Wabi. Either this
        process has seen everything since the cut-off, so a device with no newer
        admission came back on its own, or LiveKit's join time says that it has been
        there since before. Without either the person stays.

        A device the watch pass finds back without Wabi keeps a sign-out or a ban
        going for RETURN_WATCH_SECONDS more. One that Wabi let in does not, or a ban
        that was lifted while its release got lost would never end. Neither does a
        name that is only tried (listed is False), or a ban of somebody who never
        comes would not end while the room cannot be listed.
        """
        skipped, tag = "", _sign_in_tag(identity)
        with self._room_lock:
            now = int(time.time())
            admitted = self._mark_of(self._mint_marks, room, identity)
            watches = [job] if job is not None else [
                (kind, watch.get(room, {})) for kind, watch in self._watches.items()]
            for kind, targets in watches:
                marks = self._release_marks if kind == "ban" else self._mint_marks
                vouched_from = max(self._known_since_ms[kind], marks.lost.get(room, 0),
                                   (now - VOUCH_SECONDS) * 1000)
                for key in _target_keys(identity):
                    target = targets.get(key)
                    if target is None or target.until <= now or tag in target.keep:
                        continue
                    rule = key[0] if isinstance(key, tuple) else "name"
                    if kind == "ban":
                        # A ban outlasts a join token; only a release lifts it.
                        if self._mark_of(self._release_marks, room, target.account) > target.cutoff_ms:
                            continue
                    elif rule != "sign-in" and admitted > target.cutoff_ms:
                        skipped = "skippedAdmitted"
                        continue
                    if rule in ("account", "everyone"):
                        if target.keep and not tag:
                            skipped = "skippedNoSignIn"
                            continue
                        if target.cutoff_ms < vouched_from:
                            if joined_ms is None:
                                skipped = "skippedNoJoinTime"
                                continue
                            if joined_ms > target.cutoff_ms:
                                continue
                    if job is None and listed and kind != "kick" and admitted <= target.cutoff_ms:
                        target = target._replace(until=max(target.until, now + RETURN_WATCH_SECONDS))
                        targets[key] = target
                    return kind, target, ""
        return "", None, skipped

    def _watch_targets(self, kind: str, rooms: list[str], targets: dict[WatchKey, Target]) -> None:
        """Watch these keys in these rooms, unless Wabi has said otherwise since.

        A key that is already watched keeps the later cut-off, with the sign-ins
        that one leaves alone, and the later end. So after a sign-out that keeps
        one sign-in, a device whose identity names none is spared here, also when
        an earlier sign-out kept nobody: it may be the one to keep. Over the limit
        exact names go first, then single sign-ins, the one that ends first before
        the others: one account key covers every device of that account, and
        anybody can end many sign-ins by signing in and out.
        """
        watch = self._watches[kind]
        with self._room_lock:
            for room in rooms:
                watched = watch.get(room, {})
                for key, target in targets.items():
                    since = (self._mark_of(self._release_marks, room, target.account) if kind == "ban"
                             else self._mark_of(self._mint_marks, room, key))
                    if since > target.cutoff_ms:
                        continue
                    old = watched.get(key, target)
                    newer = old if old.cutoff_ms > target.cutoff_ms else target
                    watched[key] = newer._replace(until=max(old.until, target.until))
                while len(watched) > WATCH_MAX_PER_ROOM:
                    del watched[min(watched, key=lambda key: (
                        0 if isinstance(key, str) else 1 if key[0] == "sign-in" else 2, watched[key].until))]
                if watched:
                    watch[room] = watched

    @staticmethod
    def _mark_of(marks: Marks, room: str, key: WatchKey) -> int:
        """The time a mark carries, or 0. The caller holds _room_lock."""
        return marks.get(room, {}).get(key, (0, 0))[0]

    def _mark(self, marks: Marks, room: str, key: str, value: int) -> None:
        """Keep the newest time for one key. Over the limit the oldest mark goes.

        The caller holds _room_lock. Expired marks are swept now and then and not
        on every join token, which must not pay for a walk through all of them.
        """
        now = int(time.time())
        if not 0 <= now - self._marks_swept_at < WATCH_PERIOD_SECONDS:
            self._marks_swept_at = now
            for kept in (self._release_marks, self._mint_marks):
                for name in list(kept):
                    kept[name] = {one: mark for one, mark in kept[name].items()
                                  if mark[1] + MARK_SECONDS > now}
                    if not kept[name]:
                        del kept[name]
                # Nothing is vouched for from before that time anyway.
                kept.lost = {name: value for name, value in kept.lost.items()
                             if value > (now - VOUCH_SECONDS) * 1000}
        held = marks.setdefault(room, {})
        # Taken out first, so that the dict stays in the order of recording.
        held[key] = (max(value, held.pop(key, (0, 0))[0]), now)
        if len(held) > MARKS_MAX_PER_ROOM:
            lost, _recorded = held.pop(next(iter(held)))
            marks.lost[room] = max(marks.lost.get(room, 0), lost)

    def _missed_something(self, *kinds: str) -> None:
        """This process can vouch again only for a cut-off well after this moment.

        The caller holds _room_lock.
        """
        for kind in kinds:
            self._known_since_ms[kind] = (int(time.time()) + CLOCK_DIFFERENCE_SECONDS) * 1000

    def _released(self, room: str, account: str, cutoff: int) -> bool:
        """Whether a release after this cut-off lifted the account's bans."""
        with self._room_lock:
            return self._mark_of(self._release_marks, room, account) > cutoff

    def _release_rooms(self, names: list[str], account: str, cutoff: int) -> None:
        """Forget this account's earlier bans in these rooms, and mark the release."""
        with self._room_lock:
            for name in names:
                watched = self._ban_watch.get(name, {})
                for key in [key for key, target in watched.items()
                            if target.account == account and target.cutoff_ms < cutoff]:
                    del watched[key]
                if not watched:
                    self._ban_watch.pop(name, None)
                self._mark(self._release_marks, name, account, cutoff)

    def note_admitted(self, payload: dict[str, Any]) -> None:
        """Record that Wabi admitted one device, after a token was signed.

        This is what stops a late kick or sign-out removing someone Wabi has since
        let back in; it clears their watch for this device only when Wabi's
        admission is newer than their cut-off. It never touches a ban watch: a ban
        outlasts a token.

        Without a usable admittedAtMs, as today's server sends none, the node can
        no longer tell who came back through Wabi. For kicks and sign-outs up to
        five minutes from now it then uses LiveKit's join time. A time that has not
        come yet is not usable: kept as the newest, it would protect the device from
        every kick and sign-out until then.
        """
        room = payload.get("externalRoomName")
        identity = payload.get("identity")
        admitted = payload.get("admittedAtMs")
        if not isinstance(room, str) or not room or not isinstance(identity, str) or not identity:
            return
        now_ms, difference = int(time.time() * 1000), CLOCK_DIFFERENCE_SECONDS * 1000
        usable = isinstance(admitted, int) and not isinstance(admitted, bool) \
            and admitted <= now_ms + difference
        with self._room_lock:
            if usable:
                self._mark(self._mint_marks, room, identity, admitted)
            if not usable or admitted < now_ms - difference:
                self._missed_something("kick", "sign-out")
            for watch in (self._kick_watch, self._sign_out_watch):
                watched = watch.get(room, {})
                if usable and identity in watched and admitted > watched[identity].cutoff_ms:
                    del watched[identity]
                    if not watched:
                        del watch[room]

    def _expect_removal(self, job_id: str) -> None:
        """Make ready for one claimed removal job: threads, and no old result.

        The worker and the watch start with the first removal job. A job that is
        handed out again gets a new result, never the one kept from before.
        """
        with self._report_lock:
            self._kept_reports.pop(job_id, None)
        if self._removal_worker is None:
            self._removal_worker = threading.Thread(
                target=self.removal_worker, name=f"removal-{self.node_id}", daemon=True)
            self._removal_worker.start()
            threading.Thread(
                target=self._watch_forever, name=f"watch-{self.node_id}", daemon=True).start()

    def queue_removal(self, job_id: str, payload: dict[str, Any]) -> None:
        """Hand a removal job to its own worker. Nothing here blocks: a join token
        behind a removal must not wait for LiveKit. It does wait until the removals
        ahead of it are claimed, because the server hands jobs out in order and
        allows ten claims a second.

        With a full queue the refusal is kept and sent once there is room. The
        server hands a refused job out again at once, so a refusal sent now would
        use up the job's three attempts within milliseconds. Until then the job
        stays Running there, and what comes after it is claimed next.
        """
        self._expect_removal(job_id)
        try:
            self._removal_jobs.put_nowait((job_id, payload))
        except queue.Full:
            log(f"{self.label}: removal queue full; the Authority gets a job back once there is room")
            self._keep_report(job_id, RemovalReport(False, error="removal queue is full; retry later"))

    def removal_worker(self) -> None:
        """Carry out queued removals; after each one, or when idle, send one kept result.

        One at a time, because one finished job makes room for one refused job.
        """
        while not self.stop.is_set():
            try:
                job_id, payload = self._removal_jobs.get(timeout=REMOVAL_IDLE_SECONDS)
            except queue.Empty:
                pass
            else:
                self._running_removal = job_id
                self._run_removal(job_id, payload)
                self._running_removal = None
                self.stop.wait(REMOVAL_GAP_SECONDS)
            if self._kept_reports and time.monotonic() >= self._kept_retry_at:
                self._send_kept_report()
                self.stop.wait(REMOVAL_GAP_SECONDS)

    def _run_removal(self, job_id: str, payload: dict[str, Any]) -> None:
        """Carry out one removal job and report it; never raises."""
        try:
            result = (self.remove_room_participants(payload)
                      if payload.get("operation") == "remove_room_participants"
                      else self.remove_livekit_participants(payload))
        except Exception as exc:  # one bad job must not stop the worker
            self._report_removal(job_id, False, error_message=str(exc)[:500])
            if isinstance(exc, RoomOwnershipError):
                # Its text is this node's own and names no room.
                log(f"{self.label}: removal job refused: {exc}")
            else:
                log(f"{self.label}: removal job failed: {type(exc).__name__}")
        else:
            self._report_removal(job_id, True, result)
            log(f"{self.label}: removal pass checked {result['roomsChecked']} rooms, "
                f"removed {result['removed']}, {result['notPresent']} already gone")

    def _report_removal(self, job_id: str, success: bool,
                        result: dict[str, Any] | None = None, error_message: str | None = None) -> None:
        """Report one result, and keep it for later when it did not arrive."""
        report = RemovalReport(success, result, error_message)
        if not self._deliver_report(job_id, report):
            self._keep_report(job_id, report)

    def _deliver_report(self, job_id: str, report: RemovalReport) -> bool:
        """Send one result; False when it is worth sending again.

        A refusal is final: the job is gone, or no longer this node's. 408 and 429
        are not, because they only say that the server was slow or busy.
        """
        try:
            self.report_job(job_id, report.success, result_payload=report.result, error_message=report.error)
        except Exception as exc:  # a dropped connection is a plain OSError here
            log(f"{self.label}: could not report removal job: {type(exc).__name__}")
            if not isinstance(exc, HttpStatusError) or exc.status >= 500 or exc.status in {408, 429}:
                self._kept_retry_at = time.monotonic() + self.profile.poll_seconds
                return False
        return True

    def _keep_report(self, job_id: str, report: RemovalReport) -> None:
        """Keep one result, as the newest. Over the limit the oldest is dropped."""
        with self._report_lock:
            self._kept_reports.pop(job_id, None)
            self._kept_reports[job_id] = report
            dropped = max(0, len(self._kept_reports) - MAX_KEPT_REPORTS)
            for oldest in list(self._kept_reports)[:dropped]:
                del self._kept_reports[oldest]
        if dropped:
            log(f"{self.label}: too many results wait for the Authority; "
                f"dropped {dropped} removal result")

    def _send_kept_report(self) -> bool:
        """Send the oldest kept result; False when it did not arrive.

        It stays in the store meanwhile, so that a stop does not lose it. A result
        kept for the same job since then is another one and stays.
        """
        with self._report_lock:
            job_id, report = next(iter(self._kept_reports.items()), (None, None))
        if job_id is None or report is None:
            return True
        arrived = self._deliver_report(job_id, report)
        with self._report_lock:
            # `is`: an equal refusal kept since then is a new one.
            if self._kept_reports.get(job_id) is report:
                del self._kept_reports[job_id]
                if not arrived:
                    self._kept_reports[job_id] = report  # behind the others
        return arrived

    def _hand_back_removals(self) -> None:
        """The node stops: report what is unfinished, so that the server can hand it
        out again, for at most HAND_BACK_SECONDS.

        Each of these uses one of a job's three attempts. The server's own limit
        lets about 60 results through in that time. The rest stay Running there,
        for good when this node is soon online again.
        """
        why = "the Media Node stopped before this removal ran"
        deadline = time.monotonic() + HAND_BACK_SECONDS
        with self._report_lock, suppress(queue.Empty):
            while True:
                job_id, _payload = self._removal_jobs.get_nowait()
                self._kept_reports[job_id] = RemovalReport(False, error=why)
        worker = self._removal_worker
        while time.monotonic() < deadline:
            if self._kept_reports:
                if not self._send_kept_report():
                    time.sleep(0.2)
            elif worker is not None and worker.is_alive():
                worker.join(0.05)  # it may still finish its job and report it
            else:
                return
        running = self._running_removal
        if running is not None:
            self._report_removal(running, False, error_message=why)

    def remove_livekit_participants(self, payload: dict[str, Any]) -> dict[str, Any]:
        """A sign-out or a ban from the server takes people out of the named rooms
        and keeps them out, for an hour or until 12 minutes after a device's last
        return without Wabi, whichever is later. Once a device is watched by its
        name, its returns prolong only that: the watch on its whole account can
        end before, and then no longer covers a device this node never saw.

        The job names devices, ended sign-ins, whole accounts or everyone, and the
        sign-ins to leave alone. Called from the worker with the raw job payload.
        Everything is validated before any request, so a job that is only half
        understood removes nobody. The answer shapes were captured from LiveKit's
        own generated code (see livekit_room_service): anything unexpected is
        skipped and logged as a count, never guessed at.
        """
        self._validate_target(payload)
        job = validate_removal_payload(payload)
        for room in job["rooms"]:
            self._require_own_room(room, room.get("externalRoomName"))
        # cutoffAt names a whole second. Its last millisecond counts too: a token
        # that Wabi signed in that second may be older than the sign-out.
        target = Target(job["cutoffAt"] * 1000 + 999, int(time.time()) + WATCH_SECONDS,
                        keep=frozenset(job["keepSignInTags"]))
        keys: list[WatchKey] = [*job["identities"], *(("sign-in", tag) for tag in job["signInTags"]),
                                *(("account", prefix) for prefix in job["accountPrefixes"])]
        if job["everyone"]:
            keys.append(("everyone", ""))
        counts: Counter[str] = Counter()
        self._remove_and_watch("sign-out", [room["externalRoomName"] for room in job["rooms"]],
                               dict.fromkeys(keys, target), counts)
        return {key: counts[key] for key in ("removed", "notPresent", "roomsChecked")}

    def _live_rooms(self) -> set[str] | None:
        """LiveKit's live rooms, or None when it will not say (use every room)."""
        try:
            answer = self.profile.livekit_room_service("ListRooms", {}, None)
        except ControllerError as exc:
            log(f"{self.label}: could not list rooms; checking every named room ({exc})")
            return None
        rooms = (answer or {}).get("rooms")
        if not isinstance(rooms, list):
            log(f"{self.label}: unexpected ListRooms answer; checking every named room")
            return None
        return {room.get("name") for room in rooms if isinstance(room, dict)
                and isinstance(room.get("name"), str)}

    def _participants(self, room: str) -> list[Any]:
        """Who LiveKit lists in one room; raises when the answer is not a list.

        An answer the node cannot read must fail the job. Taken for an empty room
        it would be reported as done while everybody is still in there. LiveKit
        sends an empty list for a room it does not have, or not_found when it is
        set to ask the room's own node (livekit/livekit v1.13.6
        pkg/service/roomservice.go and roommanager.go): both mean nobody is there.

        A job stops at the first room that fails, here or in a removal: with 64
        rooms and a ten-second timeout, going on could hold the worker for more
        than ten minutes. The Wabi server gets the failure and may retry the job.
        """
        answer = self.profile.livekit_room_service("ListParticipants", {"room": room}, room)
        if answer is None:
            return []
        participants = answer.get("participants")
        if not isinstance(participants, list):
            raise ControllerError("LiveKit ListParticipants answer was not understood; "
                                  "nobody was removed from that room")
        return participants

    def _remove_one(self, room: str, identity: str) -> dict[str, Any] | None:
        """Remove one participant; None means they were already gone."""
        return self.profile.livekit_room_service(
            "RemoveParticipant", {"room": room, "identity": identity}, room)

    def watch_pass(self) -> None:
        """Remove watched people who are back, and drop expired watching.

        Runs every WATCH_LEAST_SECONDS to WATCH_PERIOD_SECONDS. Failures are logged
        and never stop the worker: a missed pass only means someone is removed
        later. It asks LiveKit nothing while nothing is watched.
        """
        with self._room_lock:
            now = int(time.time())
            for watch in self._watches.values():
                for room in list(watch):
                    watch[room] = {key: one for key, one in watch[room].items() if one.until > now}
                    if not watch[room]:
                        del watch[room]
            rooms = list(dict.fromkeys(room for watch in self._watches.values() for room in watch))
        if not rooms:
            return
        live = self._live_rooms()
        for room in rooms:
            if live is not None and room not in live:
                continue
            listed = True
            try:
                participants = self._participants(room)
            except AnswerTooLargeError as exc:
                log(f"{self.label}: watch could not list a room ({exc}); trying the names it holds")
                listed = False
                with self._room_lock:
                    participants = [{"identity": name} for name in dict.fromkeys(
                        key for watch in self._watches.values() for key in watch.get(room, {})
                        if isinstance(key, str))]
            except ControllerError as exc:
                log(f"{self.label}: watch could not list a room ({exc})")
                continue
            for person in participants:
                try:
                    self._remove_if_due(room, person, Counter(), listed=listed)
                except ControllerError:
                    log(f"{self.label}: watch could not remove a participant; will retry")
                    if not listed:
                        break  # a room can hold 1024 names a kind, at ten seconds each

    def _watch_forever(self) -> None:
        while not self.stop.wait(WATCH_LEAST_SECONDS + secrets.randbelow(
                WATCH_PERIOD_SECONDS - WATCH_LEAST_SECONDS + 1)):
            try:
                self.watch_pass()
            except Exception as exc:  # never let the watch stop the worker
                log(f"{self.label}: watch pass failed: {type(exc).__name__}")

    def run(self) -> None:
        """Serve this Authority until the node stops or the pairing is revoked."""
        try:
            self._serve()
        finally:
            # Not for a revoked pairing: its server refuses every result.
            if self.stop.is_set():
                self._hand_back_removals()

    def _serve(self) -> None:
        log(f"{self.label}: session started as node {self.node_id}")
        next_heartbeat = 0.0
        next_advertisement = 0.0
        while not self.stop.is_set():
            now = time.monotonic()
            pause = self.profile.poll_seconds
            try:
                if now >= next_heartbeat:
                    self.heartbeat()
                    next_heartbeat = now + self.profile.heartbeat_seconds
                if now >= next_advertisement:
                    self.advertise()
                    next_advertisement = now + self.profile.heartbeat_seconds

                job = self.claim_job()
                if job:
                    self.dispatch_job(job)
                    continue
            except HttpStatusError as exc:
                if exc.status in {401, 403}:
                    log(f"{self.label}: pairing rejected/revoked; stopping this Authority session. "
                        f"To pair again, see {PAIR_AGAIN_GUIDE}")
                    return
                log(f"{self.label}: HTTP error: {exc}")
                if exc.status == 429:
                    pause = min(pause, BUSY_SECONDS)
            except ControllerError as exc:
                log(f"{self.label}: {exc}")
            except Exception as exc:  # keep another Authority from taking down the node
                log(f"{self.label}: unexpected error: {type(exc).__name__}: {exc}")

            self.stop.wait(pause)

    def dispatch_job(self, job: dict[str, Any]) -> None:
        """Send a removal job to its worker; run anything else on this thread.

        join tokens and grants stay on the main loop so they are never queued
        behind a slow LiveKit call, and run() goes straight back to claiming. A
        release asks LiveKit nothing and is carried out here at once: in the
        queue it would wait behind a ban it has already lifted, and that ban
        would remove somebody Wabi has let back in.
        """
        payload = job.get("payload")
        if isinstance(payload, dict) and payload.get("operation") in REMOVAL_OPERATIONS:
            job_id = job.get("jobId")
            if not isinstance(job_id, str) or not job_id:
                raise ControllerError("claimed job missing jobId")
            if job.get("kind") != "media_relay":
                self.report_job(job_id, False, error_message="unsupported job for media node")
                return
            if payload.get("operation") == "remove_room_participants" and payload.get("mode") == "release":
                self._expect_removal(job_id)
                self._run_removal(job_id, payload)
                return
            self.queue_removal(job_id, payload)
            return
        self.handle_job(job)

    def handle_job(self, job: dict[str, Any]) -> None:
        job_id = job.get("jobId")
        kind = job.get("kind")
        payload = job.get("payload")
        if not isinstance(job_id, str) or not job_id:
            raise ControllerError("claimed job missing jobId")
        if kind != "media_relay" or not isinstance(payload, dict):
            self.report_job(job_id, False, error_message="unsupported job for media node")
            return

        operation = payload.get("operation") or "activate_room"
        try:
            if operation == "activate_room":
                result = self.activate_room(payload)
            elif operation == "mint_token":
                result = self.mint_token(payload)
            elif operation == "update_participant_permissions":
                result = self.update_participant_permissions(payload)
            elif operation == "remove_participants":
                result = self.remove_livekit_participants(payload)
            elif operation == "remove_room_participants":
                result = self.remove_room_participants(payload)
            else:
                raise ControllerError(f"unsupported media operation: {operation}")
        except Exception as exc:
            self.report_job(job_id, False, error_message=str(exc)[:500])
            raise
        else:
            self.report_job(job_id, True, result_payload=result)
            if operation == "activate_room":
                log(
                    f"{self.label}: activated room {result['roomId']} "
                    f"as {result['externalRoomName']}"
                )
            elif operation == "mint_token":
                log(f"{self.label}: minted scoped token for {result['identity']}")
            elif operation in REMOVAL_OPERATIONS:
                # Counts only: never log who was removed.
                log(f"{self.label}: removal pass checked {result['roomsChecked']} rooms, "
                    f"removed {result['removed']}, {result['notPresent']} already gone")
            elif result["updated"]:
                log(f"{self.label}: updated participant permissions")
            else:
                log(f"{self.label}: nobody is in the room under the bare account name; nothing to update")


def pair_authority(
    authority: dict[str, Any],
    profile: MediaProfile,
    store: PairingStore,
) -> dict[str, Any] | None:
    url = normalize_base_url(require_string(authority, "url"))
    existing = store.get(url)
    token = authority.get("pairingToken")
    if existing:
        if token:
            log(f"{url}: a pairing is already saved, so the pairingToken in the config is not used "
                f"and can be removed. To pair again with a new one, see {PAIR_AGAIN_GUIDE}")
        return existing

    if not isinstance(token, str) or not token.strip():
        log(f"{url}: no saved pairing and no pairingToken; skipping")
        return None

    label = str(authority.get("name") or profile.display_name).strip()
    body = {
        "token": token.strip(),
        "displayName": label,
        "publicKey": store.physical_public_key,
        "reachability": "public_reachable",
        "endpoint": profile.sfu_endpoint,
    }
    allowed = os.environ.get("WABI_HELPER_ALLOW_PUBLIC_HTTP", "").strip().lower() in ("1", "true", "yes")
    if sent_in_the_clear(url) and not allowed:
        raise ControllerError(
            f"{url}: not joining, the pairing code and this node's secret would cross the internet unencrypted. "
            "Use https://, or set WABI_HELPER_ALLOW_PUBLIC_HTTP=true.")
    response = http_json("POST", f"{url}/api/nodes/join", body)
    if not response:
        raise ControllerError(f"{url}: empty join response")
    node = response.get("node")
    if not isinstance(node, dict):
        raise ControllerError(f"{url}: join response missing node")
    node_id = node.get("nodeId")
    node_secret = response.get("nodeSecret")
    authority_node_id = response.get("authorityNodeId")
    if not all(isinstance(v, str) and v for v in (node_id, node_secret, authority_node_id)):
        raise ControllerError(f"{url}: incomplete join response")

    pairing = {
        "authorityUrl": url,
        "authorityNodeId": authority_node_id,
        "nodeId": node_id,
        "nodeSecret": node_secret,
        "displayName": label,
    }
    store.put(url, pairing)
    log(f"{url}: paired as node {node_id}; the one-time pairingToken can now be removed")
    return pairing


def validate_config(config: dict[str, Any]) -> tuple[MediaProfile, list[dict[str, Any]]]:
    profile = MediaProfile(config)
    authorities = config.get("authorities")
    if not isinstance(authorities, list) or not authorities:
        raise ControllerError("config must include a non-empty authorities array")
    normalized: list[dict[str, Any]] = []
    seen: set[str] = set()
    for index, entry in enumerate(authorities):
        if not isinstance(entry, dict):
            raise ControllerError(f"authorities[{index}] must be an object")
        url = normalize_base_url(require_string(entry, "url"))
        if url in seen:
            raise ControllerError(f"duplicate Authority URL: {url}")
        seen.add(url)
        copy = dict(entry)
        copy["url"] = url
        normalized.append(copy)
    return profile, normalized


def warn_shared_communities(store: PairingStore) -> None:
    """Name pairings already saved with one community. Both keep being served."""
    for first, second in store.shared_tenants():
        log(f"pairings.json: {first} and {second} are saved with the same community, so each can "
            "act in the other's rooms. See docs/deployment/SHARED_MEDIA_NODE_SETUP.md, section 4a")


def keep_owner(path: Path, before: os.stat_result) -> None:
    """Give a rewritten file back to the user and group that owned it.

    The write replaces the file. After a run as root the private file would
    belong to root, and the node could not start for any community.
    """
    now = path.stat()
    if (now.st_uid, now.st_gid) != (before.st_uid, before.st_gid):
        os.chown(path, before.st_uid, before.st_gid)


def clear_community(path: Path, authority: str) -> int:
    """--clear-community: forget which community one pairing serves, then exit."""
    return change_pairing(path, authority, PairingStore.clear_tenant, "community cleared",
                          "its next job decides it again. Start the node now")


def forget_pairing(path: Path, authority: str) -> int:
    """--forget-pairing: remove one pairing, so that a new token can pair again, then exit.

    No copy is kept: it would hold the node secret of every pairing.
    """
    return change_pairing(path, authority, PairingStore.forget, "pairing forgotten",
                          "to pair again, put a new pairing token of that Wabi server into the "
                          "config as pairingToken, then start the node")


def change_pairing(path: Path, authority: str, change: Callable[[PairingStore, str], bool],
                   done: str, then: str) -> int:
    """Change one saved pairing while the node is stopped. Returns the exit code."""
    try:
        url = normalize_base_url(authority)
        if not path.exists():
            raise ControllerError(f"no pairing state at {path}")
        before = path.stat()
        changed = change(PairingStore(path), url)
    except ControllerError as exc:
        log(str(exc))
        return 2
    except OSError as exc:
        log(f"could not write {path}: {type(exc).__name__}; nothing was changed")
        return 1
    if not changed:
        log(f"{url}: no community was saved; nothing to clear")
        return 0
    try:
        keep_owner(path, before)
    except OSError as exc:
        log(f"{url}: {done}, but the owner of {path} changed and could not be set back "
            f"({type(exc).__name__}). The node may not be able to read the file; correct its owner "
            "before you start the node")
        return 1
    log(f"{url}: {done}; {then}")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="Run one Wabi Media Node for many Authorities")
    parser.add_argument("--config", default="wabi.media-node.json", help="media-node JSON config")
    parser.add_argument(
        "--state-dir",
        default="data/wabi-media-node",
        help="private local state directory (default: data/wabi-media-node)",
    )
    parser.add_argument("--check", action="store_true", help="validate config and exit")
    repair = parser.add_mutually_exclusive_group()
    repair.add_argument(
        "--clear-community",
        metavar="AUTHORITY_URL",
        help="with the node stopped: forget which community this Authority's pairing serves, then exit",
    )
    repair.add_argument(
        "--forget-pairing",
        metavar="AUTHORITY_URL",
        help="with the node stopped: remove this Authority's saved pairing, so that a new "
             "pairingToken can pair again, then exit",
    )
    args = parser.parse_args()

    if args.clear_community is not None:
        return clear_community(Path(args.state_dir) / "pairings.json", args.clear_community)
    if args.forget_pairing is not None:
        return forget_pairing(Path(args.state_dir) / "pairings.json", args.forget_pairing)

    try:
        config = load_json(Path(args.config))
        profile, authorities = validate_config(config)
    except ControllerError as exc:
        log(str(exc))
        return 2

    if args.check:
        token_state = "ready" if (profile.livekit_api_key and profile.livekit_api_secret) else "not configured"
        log(
            f"config valid: provider={profile.provider} endpoint={profile.sfu_endpoint} "
            f"authorities={len(authorities)} token-signing={token_state}"
        )
        return 0

    try:
        profile.ensure_token_signing_ready()
    except ControllerError as exc:
        log(str(exc))
        return 2

    state_dir = Path(args.state_dir)
    try:
        store = PairingStore(state_dir / "pairings.json")
    except ControllerError as exc:
        log(str(exc))
        return 2
    if not store.path.exists():
        atomic_write_private_json(store.path, store.data)
    warn_shared_communities(store)

    pairings: list[tuple[dict[str, Any], dict[str, Any]]] = []
    for authority in authorities:
        try:
            pairing = pair_authority(authority, profile, store)
        except ControllerError as exc:
            log(str(exc))
            continue
        if pairing:
            pairings.append((authority, pairing))

    if not pairings:
        log("no usable Authority pairings; nothing to serve")
        return 1

    stop = threading.Event()

    def request_stop(_signum: int, _frame: Any) -> None:
        stop.set()

    signal.signal(signal.SIGINT, request_stop)
    signal.signal(signal.SIGTERM, request_stop)

    threads: list[threading.Thread] = []
    for authority, pairing in pairings:
        session = AuthoritySession(authority, pairing, profile, stop, store)
        thread = threading.Thread(
            target=session.run,
            name=f"wabi-media-{session.node_id}",
            daemon=True,
        )
        thread.start()
        threads.append(thread)

    log(
        f"serving {len(threads)} independent Wabi Authorities through "
        f"{profile.provider} at {profile.sfu_endpoint}"
    )
    try:
        while not stop.wait(1.0):
            if not any(thread.is_alive() for thread in threads):
                log("all Authority sessions stopped")
                return 1
    finally:
        stop.set()
        # One deadline for all: the waits for several Authorities must not add up.
        deadline = time.monotonic() + STOP_SECONDS
        for thread in threads:
            thread.join(timeout=max(0.0, deadline - time.monotonic()))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
