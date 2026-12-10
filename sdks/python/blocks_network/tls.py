"""Trust policy for every HTTPS request the SDK makes itself.

The SDK verifies servers against the certifi bundle rather than the
interpreter's default store, so the trusted roots move with the
``certifi`` floor in ``pyproject.toml`` instead of with whatever CA file
the host OS or Python build happens to ship. PubNub's HTTPX transport
also defaults to certifi, so both paths share one trust store.
"""

from __future__ import annotations

import logging
import ssl
import threading

import certifi

logger = logging.getLogger(__name__)

_FIRST_OPENSSL_WITH_HYBRID_KEX = (3, 5)

_warn_lock = threading.Lock()
_warn_checked = False


def warn_if_no_post_quantum_tls() -> None:
    global _warn_checked
    with _warn_lock:
        if _warn_checked:
            return
        _warn_checked = True
    if tuple(ssl.OPENSSL_VERSION_INFO[:2]) >= _FIRST_OPENSSL_WITH_HYBRID_KEX:
        return
    logger.warning(
        "Python's TLS library is %s, which cannot negotiate post-quantum key exchange "
        "(X25519MLKEM768). Connections stay encrypted with classical key exchange. "
        "Use a Python linked against OpenSSL 3.5 or later; see 'Post-quantum TLS' "
        "in the SDK README.",
        ssl.OPENSSL_VERSION,
    )


def https_context() -> ssl.SSLContext:
    """Return a verifying TLS context that trusts only the certifi bundle."""
    warn_if_no_post_quantum_tls()
    return ssl.create_default_context(cafile=certifi.where())
