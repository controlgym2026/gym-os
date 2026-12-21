"""Health endpoints and access-log noise filter.

/health        liveness. No database, no auth, no tenant. Render's health check
               and the cron-job.org keep-alive hit this.
/health/ready  readiness. One trivial database round trip with a 3 s timeout.

Both accept GET and HEAD. FastAPI's @get registers GET only, so a HEAD (which
uptime monitors such as cron-job.org send) got "405 Method Not Allowed".

Why nothing can block these routes (checked in main.py / auth.py):
* Auth, tenant lookup and the suspended-tenant 402 are per-route dependencies
  (get_current_user / get_current_staff), not middleware. These routes declare
  no dependencies, so none of that runs.
* Rate limits are per-route too (members_export, member_share, biometric).
* The only app-wide middleware is CORS, which passes simple GET/HEAD requests
  through untouched (it only answers OPTIONS preflights itself).
* The paths are registered without a trailing slash, so /health and
  /health/ready are served directly; only /health/ (with a slash) would get
  Starlette's 307 redirect.
"""

import logging
import os
from concurrent.futures import ThreadPoolExecutor
from concurrent.futures import TimeoutError as FutureTimeout

from fastapi import APIRouter
from fastapi.responses import JSONResponse

import auth

logger = logging.getLogger("gym_os.health")

router = APIRouter()

READY_TIMEOUT_SECONDS = 3.0
HEALTH_PATHS = frozenset({"/health", "/health/ready"})

# Small dedicated pool: a hung database can tie up at most two threads here,
# never FastAPI's main threadpool. Extra checks queue and time out to 503.
_db_pool = ThreadPoolExecutor(max_workers=2, thread_name_prefix="health-db")


def _commit() -> str:
    return (os.environ.get("RENDER_GIT_COMMIT") or "")[:7] or "unknown"


@router.api_route("/health", methods=["GET", "HEAD"])
def health() -> dict[str, str]:
    """Liveness. Dependency-free on purpose: a database blip must not make
    Render restart the service."""
    return {"status": "ok", "commit": _commit()}


def _ping_db() -> None:
    """The cheapest real round trip the existing supabase-py layer allows.
    PostgREST cannot run raw `SELECT 1`; a LIMIT 0 select executes a query in
    Postgres and returns no rows, so no tenant data is read."""
    auth.get_admin_client().table("tenant").select("id").limit(0).execute()


@router.api_route("/health/ready", methods=["GET", "HEAD"])
def health_ready() -> JSONResponse:
    future = _db_pool.submit(_ping_db)
    try:
        future.result(timeout=READY_TIMEOUT_SECONDS)
    except FutureTimeout:
        future.cancel()
        logger.warning(
            "readiness: database check timed out after %ss", READY_TIMEOUT_SECONDS
        )
        return JSONResponse({"status": "degraded", "db": "down"}, status_code=503)
    except Exception:
        # Real cause goes to the server log only, never to the client.
        logger.exception("readiness: database check failed")
        return JSONResponse({"status": "degraded", "db": "down"}, status_code=503)
    return JSONResponse({"status": "ready"})


class HealthAccessLogFilter(logging.Filter):
    """Drop uvicorn access-log lines for the health paths only.

    uvicorn.access records carry args
    (client_addr, method, full_path, http_version, status_code); full_path
    includes any query string, so strip it before comparing.
    """

    def filter(self, record: logging.LogRecord) -> bool:
        args = record.args
        if isinstance(args, tuple) and len(args) >= 3 and isinstance(args[2], str):
            return args[2].split("?", 1)[0] not in HEALTH_PATHS
        return True


def install_access_log_filter() -> None:
    access = logging.getLogger("uvicorn.access")
    if not any(isinstance(f, HealthAccessLogFilter) for f in access.filters):
        access.addFilter(HealthAccessLogFilter())
