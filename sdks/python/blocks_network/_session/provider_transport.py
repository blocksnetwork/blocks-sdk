"""One provider session's PubNub client, narrowed to what the provider runtime uses."""

from __future__ import annotations

from concurrent.futures import TimeoutError as FutureTimeout
from typing import Any, Callable, Dict, List, Optional, Protocol, Tuple

from pubnub.callbacks import SubscribeCallback

from ..artifacts import download_artifact
from ..stream.stream_client import _map_transport_category
from ..types import ArtifactRef
from .futures import spawn
from .session_history import HISTORY_PAGE, HISTORY_PAGE_TIMEOUT_S

# (channel, publisher, message, timetoken)
OnMessage = Callable[[Optional[str], Optional[str], Any, Optional[int]], None]
# Receives a neutral category: "connected", "reconnected", "access_denied", ...
OnStatus = Callable[[str], None]
# (timetoken, publisher, message)
HistoryEntry = Tuple[int, Optional[str], Any]


class SessionClient(Protocol):
    def set_token(self, token: str) -> None: ...

    def listen(self, on_message: OnMessage, on_status: OnStatus) -> None: ...

    def subscribe(self, channel: str) -> None: ...

    def publish(self, channel: str, message: Dict[str, Any], meta: Dict[str, Any]) -> None:
        """Return once delivered; raise on failure."""
        ...

    def fetch_history_page(
        self, channel: str, end: Optional[int], start: Optional[int]
    ) -> List[HistoryEntry]:
        """The newest ``HISTORY_PAGE`` messages with ``end <= timetoken < start``; raise on failure."""
        ...

    def download_artifact(self, ref: Any) -> bytes: ...

    def close(self, channel: str) -> None: ...


class PubNubSessionClient:
    def __init__(self, pubnub: Any) -> None:
        self._pubnub = pubnub
        self._listener: Any = None

    def set_token(self, token: str) -> None:
        self._pubnub.set_token(token)

    def listen(self, on_message: OnMessage, on_status: OnStatus) -> None:
        class _Listener(SubscribeCallback):
            def message(self, _pubnub: Any, event: Any) -> None:
                on_message(
                    getattr(event, "channel", None),
                    getattr(event, "publisher", None),
                    getattr(event, "message", None),
                    _timetoken_of(event),
                )

            def status(self, _pubnub: Any, status: Any) -> None:
                on_status(_map_transport_category(getattr(status, "category", None)))

            def presence(self, _pubnub: Any, _event: Any) -> None:
                pass

        # Kept only once added: a close racing this then removes a listener that is installed.
        listener = _Listener()
        self._pubnub.add_listener(listener)
        self._listener = listener

    def subscribe(self, channel: str) -> None:
        self._pubnub.subscribe().channels([channel]).execute()

    def publish(self, channel: str, message: Dict[str, Any], meta: Dict[str, Any]) -> None:
        self._pubnub.publish().channel(channel).message(message).meta(meta).should_store(
            True
        ).use_post(True).sync()

    def fetch_history_page(
        self, channel: str, end: Optional[int], start: Optional[int]
    ) -> List[HistoryEntry]:
        def fetch() -> List[HistoryEntry]:
            builder = (
                self._pubnub.fetch_messages()
                .channels([channel])
                .maximum_per_channel(HISTORY_PAGE)
                # Counterpart filtering needs each entry's publisher.
                .include_uuid(True)
            )
            if end is not None:
                builder = builder.end(end)
            if start is not None:
                builder = builder.start(start)
            result = getattr(builder.sync(), "result", None)
            items = (getattr(result, "channels", None) or {}).get(channel) or []
            return [(int(i.timetoken), getattr(i, "uuid", None), i.message) for i in items]

        try:
            return spawn(fetch, "blocks-provider-history").result(timeout=HISTORY_PAGE_TIMEOUT_S)
        except FutureTimeout:
            raise TimeoutError(
                f"session history page did not answer within {HISTORY_PAGE_TIMEOUT_S:g} s"
            ) from None

    def download_artifact(self, ref: Any) -> bytes:
        artifact_ref = ref if isinstance(ref, ArtifactRef) else ArtifactRef.from_dict(ref)
        return download_artifact(artifact_ref, self._pubnub).data

    def close(self, channel: str) -> None:
        """Safe to call again: each step runs even if an earlier one raises."""
        listener, self._listener = self._listener, None
        steps = [
            lambda: self._pubnub.unsubscribe().channels([channel]).execute(),
            self._pubnub.stop,
        ]
        if listener is not None:
            steps.insert(0, lambda: self._pubnub.remove_listener(listener))
        errors = []
        for step in steps:
            try:
                step()
            except Exception as exc:
                errors.append(exc)
        if errors:
            raise errors[0]


def _timetoken_of(event: Any) -> Optional[int]:
    try:
        return int(getattr(event, "timetoken", None))
    except (TypeError, ValueError):
        return None


def fetch_session_history(
    client: SessionClient,
    channel: str,
    end: Optional[int],
    stopped: Callable[[], bool] = lambda: False,
) -> List[HistoryEntry]:
    """Every page back to ``end``, inclusive, oldest first. Raises if any page fails, so a
    partial replay is never applied."""
    fetched: List[HistoryEntry] = []
    start: Optional[int] = None
    while not stopped():
        page = client.fetch_history_page(channel, end, start)
        fetched.extend(page)
        if len(page) < HISTORY_PAGE:
            break
        oldest = min(timetoken for timetoken, _, _ in page)
        # A page that does not move the cursor back would repeat forever.
        if start is not None and oldest >= start:
            break
        start = oldest
    fetched.sort(key=lambda entry: entry[0])
    return fetched
