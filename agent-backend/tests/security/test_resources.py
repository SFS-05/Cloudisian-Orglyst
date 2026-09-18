import asyncio
import logging

import pytest

from app.config.settings import Settings
from app.security.resources import ResourceMiddleware


def scope():
    return {"type": "http", "method": "POST", "path": "/", "headers": [], "state": {}}


async def request_body():
    return {"type": "http.request", "body": b"", "more_body": False}


async def test_total_timeout_cancels_work_and_releases_capacity():
    cancelled = asyncio.Event()

    async def work(scope, receive, send):
        try:
            await asyncio.Event().wait()
        finally:
            cancelled.set()

    settings = Settings(_env_file=None, request_timeout_seconds=0.01)
    middleware = ResourceMiddleware(work, settings, logging.getLogger("test"))
    messages = []

    async def send(message):
        messages.append(message)

    await middleware(scope(), request_body, send)
    assert messages[0]["status"] == 504
    assert cancelled.is_set() and middleware.active == 0


async def test_concurrency_limit_rejects_instead_of_unbounded_queue():
    entered, finish = asyncio.Event(), asyncio.Event()

    async def work(scope, receive, send):
        entered.set()
        await finish.wait()
        await send({"type": "http.response.start", "status": 200, "headers": []})
        await send({"type": "http.response.body", "body": b"ok"})

    middleware = ResourceMiddleware(
        work,
        Settings(_env_file=None, max_concurrent_requests=1),
        logging.getLogger("test"),
    )
    first_messages, second_messages = [], []

    async def send_first(message):
        first_messages.append(message)

    async def send_second(message):
        second_messages.append(message)

    first = asyncio.create_task(middleware(scope(), request_body, send_first))
    await entered.wait()
    await middleware(scope(), request_body, send_second)
    assert second_messages[0]["status"] == 429
    finish.set()
    await first
    assert first_messages[0]["status"] == 200 and middleware.active == 0


async def test_chunked_input_limit_and_disconnect():
    called = False

    async def work(scope, receive, send):
        nonlocal called
        called = True

    middleware = ResourceMiddleware(
        work,
        Settings(_env_file=None, max_request_body_bytes=256),
        logging.getLogger("test"),
    )
    chunks = iter(
        [
            {"type": "http.request", "body": b"x" * 200, "more_body": True},
            {"type": "http.request", "body": b"x" * 100, "more_body": False},
        ]
    )
    messages = []

    async def receive():
        return next(chunks)

    async def send(message):
        messages.append(message)

    await middleware(scope(), receive, send)
    assert not called and messages[0]["status"] == 413

    async def disconnected():
        return {"type": "http.disconnect"}

    await middleware(scope(), disconnected, send)
    assert middleware.active == 0


async def test_external_cancellation_not_swallowed():
    async def work(scope, receive, send):
        raise asyncio.CancelledError()

    async def send(message):
        pytest.fail("Cancelled request must not produce a response")

    middleware = ResourceMiddleware(work, Settings(_env_file=None), logging.getLogger("test"))
    with pytest.raises(asyncio.CancelledError):
        await middleware(scope(), request_body, send)
    assert middleware.active == 0
