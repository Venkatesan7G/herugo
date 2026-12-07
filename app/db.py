"""PostgreSQL access: one small connection pool per process, three helpers.

Every statement uses bound parameters (%s); nothing is formatted into SQL.
"""
import psycopg
from psycopg.rows import dict_row
from psycopg_pool import ConnectionPool, PoolTimeout

from . import config

# What the app turns into a plain 503 instead of a stack trace.
ERRORS = (psycopg.OperationalError, psycopg.InterfaceError, PoolTimeout)

_pool: ConnectionPool | None = None


def pool() -> ConnectionPool:
    global _pool
    if _pool is None:
        _pool = ConnectionPool(
            config.DATABASE_URL, min_size=1, max_size=config.DB_POOL_SIZE, timeout=5,
            kwargs={"row_factory": dict_row, "autocommit": True, "connect_timeout": 5, "client_encoding": "utf8",
                    **({"password": config.DB_PASSWORD} if config.DB_PASSWORD else {})},
            open=True, name="herugo",
        )
    return _pool


def one(sql: str, params: tuple | dict = ()) -> dict | None:
    with pool().connection() as conn:
        return conn.execute(sql, params).fetchone()


def rows(sql: str, params: tuple | dict = ()) -> list[dict]:
    with pool().connection() as conn:
        return conn.execute(sql, params).fetchall()


def run(sql: str, params: tuple | dict = ()) -> int:
    """Execute; return the number of rows touched."""
    with pool().connection() as conn:
        return conn.execute(sql, params).rowcount


def listener() -> psycopg.Connection:
    """A connection of its own for LISTEN (a pooled one could be handed to someone else).
    Must connect to Postgres directly: LISTEN doesn't work through a transaction pooler."""
    conn = psycopg.connect(config.DATABASE_URL, autocommit=True, connect_timeout=5,
                           **({"password": config.DB_PASSWORD} if config.DB_PASSWORD else {}))
    conn.execute("LISTEN jobs")
    return conn
