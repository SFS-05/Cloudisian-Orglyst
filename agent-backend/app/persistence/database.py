import asyncio
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from dataclasses import dataclass

from sqlalchemy import text
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker, create_async_engine
from sqlalchemy.orm import DeclarativeBase

from app.security.tenant import TenantContext


class Base(DeclarativeBase):
    """No application tables until a persistent use case is enabled."""


@dataclass(frozen=True)
class TenantSession:
    context: TenantContext
    session: AsyncSession


class Database:
    def __init__(self, url: str) -> None:
        self._engine = create_async_engine(
            url, echo=False, hide_parameters=True, pool_pre_ping=True
        )
        self._sessions = async_sessionmaker(self._engine, expire_on_commit=False)

    @asynccontextmanager
    async def session(self, context: TenantContext) -> AsyncIterator[TenantSession]:
        # Future repositories MUST filter by this context; sessions alone do not provide RLS.
        async with self._sessions() as session, session.begin():
            yield TenantSession(context, session)

    async def ready(self) -> bool:
        try:
            async with asyncio.timeout(2), self._engine.connect() as connection:
                await connection.execute(text("SELECT 1"))
            return True
        except (SQLAlchemyError, OSError, TimeoutError):
            return False

    async def close(self) -> None:
        await self._engine.dispose()
