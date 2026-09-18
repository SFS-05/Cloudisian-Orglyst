import json
from typing import Literal

import httpx
from pydantic import JsonValue, TypeAdapter

from app.common.errors import ResourceLimitError


async def bounded_json(
    client: httpx.AsyncClient,
    method: Literal["GET", "POST"],
    url: str,
    *,
    max_bytes: int,
    io_timeout: float,
    headers: dict[str, str] | None = None,
    payload: dict[str, JsonValue] | None = None,
) -> JsonValue:
    async with client.stream(
        method,
        url,
        headers=headers,
        json=payload,
        timeout=io_timeout,
        follow_redirects=False,
    ) as response:
        response.raise_for_status()
        data = bytearray()
        async for chunk in response.aiter_bytes():
            data.extend(chunk)
            if len(data) > max_bytes:
                raise ResourceLimitError()
        return TypeAdapter(JsonValue).validate_python(json.loads(data))
