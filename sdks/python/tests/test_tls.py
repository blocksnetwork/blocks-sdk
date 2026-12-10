from __future__ import annotations

import logging
import ssl
import threading
import time
from unittest.mock import MagicMock

import pytest

import blocks_network.tls as tls

OLD_OPENSSL = ("OpenSSL 3.0.13 30 Jan 2024", (3, 0, 0, 13, 0))


@pytest.fixture(autouse=True)
def _fresh_process(monkeypatch):
    monkeypatch.setattr(tls, "_warn_checked", False)


def _use_tls_library(monkeypatch, name: str, info: tuple) -> None:
    monkeypatch.setattr(ssl, "OPENSSL_VERSION", name)
    monkeypatch.setattr(ssl, "OPENSSL_VERSION_INFO", info)


def _tls_warnings(caplog) -> list[str]:
    return [r.getMessage() for r in caplog.records if r.name == "blocks_network.tls"]


@pytest.mark.parametrize(
    ("name", "info", "warns"),
    [
        (*OLD_OPENSSL, True),
        ("OpenSSL 3.5.0 8 Apr 2025", (3, 5, 0, 0, 0), False),
        ("OpenSSL 4.0.0 14 Apr 2026", (4, 0, 0, 0, 0), False),
    ],
)
def test_warns_only_when_the_tls_library_predates_openssl_3_5(
    monkeypatch, caplog, name, info, warns
) -> None:
    _use_tls_library(monkeypatch, name, info)

    with caplog.at_level(logging.WARNING, logger="blocks_network.tls"):
        tls.warn_if_no_post_quantum_tls()

    messages = _tls_warnings(caplog)
    if warns:
        assert len(messages) == 1
        assert name in messages[0]
    else:
        assert messages == []


def _sdk_connections(monkeypatch) -> dict:
    import blocks_network.pubnub_client as pc

    monkeypatch.setattr(pc, "_PUBNUB_AVAILABLE", True)
    monkeypatch.setattr(pc, "PNConfiguration", MagicMock())
    monkeypatch.setattr(pc, "PubNub", MagicMock())
    return {
        "pubnub client": lambda: pc.create_pubnub_client(subscribe_key="sub-c-test"),
        "https context": tls.https_context,
    }


@pytest.mark.parametrize("first", ["pubnub client", "https context"])
def test_each_sdk_connection_warns_on_its_own(monkeypatch, caplog, first) -> None:
    _use_tls_library(monkeypatch, *OLD_OPENSSL)
    connect = _sdk_connections(monkeypatch)

    with caplog.at_level(logging.WARNING, logger="blocks_network.tls"):
        connect[first]()

    assert len(_tls_warnings(caplog)) == 1


def test_sdk_connections_warn_once_per_process(monkeypatch, caplog) -> None:
    _use_tls_library(monkeypatch, *OLD_OPENSSL)
    connect = _sdk_connections(monkeypatch)

    with caplog.at_level(logging.WARNING, logger="blocks_network.tls"):
        for make_connection in [*connect.values(), *connect.values()]:
            make_connection()

    assert len(_tls_warnings(caplog)) == 1


class _SlowVersionInfo(tuple):
    """Widens the window between two threads' first check, so a missing lock shows."""

    def __getitem__(self, index):
        time.sleep(0.05)
        return super().__getitem__(index)


def test_concurrent_first_connections_warn_once(monkeypatch, caplog) -> None:
    _use_tls_library(monkeypatch, OLD_OPENSSL[0], _SlowVersionInfo(OLD_OPENSSL[1]))
    start = threading.Barrier(8)

    def first_connection() -> None:
        start.wait()
        tls.warn_if_no_post_quantum_tls()

    threads = [threading.Thread(target=first_connection) for _ in range(8)]
    with caplog.at_level(logging.WARNING, logger="blocks_network.tls"):
        for t in threads:
            t.start()
        for t in threads:
            t.join()

    assert len(_tls_warnings(caplog)) == 1
