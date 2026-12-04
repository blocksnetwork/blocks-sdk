"""
Protocol versioning constants and helpers for the Blocks Python SDK.

This is the single source of truth for protocol version values in the
Python SDK. All modules that need version strings import from here.
"""

from __future__ import annotations

import importlib.metadata
from typing import List

# ---------------------------------------------------------------------------
# Protocol version constants
# ---------------------------------------------------------------------------

CURRENT_PROTOCOL_VERSION: str = "2026-05-01"
"""The current (preferred) Blocks wire protocol version."""

SUPPORTED_PROTOCOL_VERSIONS: List[str] = ["2026-05-01"]
"""All protocol versions this SDK can speak."""

SESSION_WIRE_PROTOCOL_VERSION: str = "2026-12-01"
"""Declared at connect by an instance that lets the backend mint its instance id.

A connect declaration only, never a task or header version: a published SDK
fails a targeted StartTask whose version it lacks.
"""

DEPRECATED_PROTOCOL_VERSIONS: List[str] = []
"""Protocol versions that are still supported but deprecated."""

PROTOCOL_VERSION_HEADER: str = "Blocks-Protocol-Version"
"""HTTP header name for protocol version on all guarded endpoints."""

# ---------------------------------------------------------------------------
# SDK package version
# ---------------------------------------------------------------------------


def _resolve_sdk_version() -> str:
    """Resolve the SDK package version from installed metadata.

    Falls back to ``"unknown"`` if the package is not installed or
    metadata is unavailable.
    """
    try:
        return importlib.metadata.version("blocks-network")
    except Exception:
        return "unknown"


SDK_VERSION: str = _resolve_sdk_version()
"""The installed ``blocks-network`` Python package version."""

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------


def connect_protocol_versions(own_instance_id: bool) -> List[str]:
    """The ``protocolVersions`` an instance declares at connect.

    One that brings its own instance id connects as an SDK from before the
    session wire did, so it leaves the session-wire version out.
    """
    if own_instance_id:
        return list(SUPPORTED_PROTOCOL_VERSIONS)
    return [*SUPPORTED_PROTOCOL_VERSIONS, SESSION_WIRE_PROTOCOL_VERSION]


def presence_protocol_versions(renews_control_token: bool) -> List[str]:
    """The ``protocolVersions`` an instance declares in Presence.

    The session-wire version there means "this instance renews its own
    control token", so a StartTask producer leaves the control token out; an
    instance connect gave no renewable token leaves it out and still takes
    StartTask's.
    """
    return connect_protocol_versions(not renews_control_token)


def is_supported(version: str) -> bool:
    """Return ``True`` if *version* is in the supported set."""
    return version in SUPPORTED_PROTOCOL_VERSIONS


def is_deprecated(version: str) -> bool:
    """Return ``True`` if *version* is deprecated but still supported."""
    return version in DEPRECATED_PROTOCOL_VERSIONS
