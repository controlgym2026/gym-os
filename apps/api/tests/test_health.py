"""/health (liveness), /health/ready (readiness) and the access-log filter."""

import logging
import threading

import pytest
from fastapi.testclient import TestClient

import auth
import health
from main import app

SECRET = "connect failed: postgres://admin:hunter2@db.internal.example:6543/postgres (PostgreSQL 15.8)"


@pytest.fixture
def client():
    return TestClient(app)


@pytest.fixture(autouse=True)
def _no_real_db(monkeypatch):
    """Any accidental real database call fails loudly."""

    def _boom():
        raise AssertionError("health tests must not reach a real database")

    monkeypatch.setattr(auth, "get_admin_client", _boom)


# --- /health ---------------------------------------------------------------------


def test_health_get(client, monkeypatch):
    monkeypatch.setenv("RENDER_GIT_COMMIT", "0123456789abcdef")
    r = client.get("/health")
    assert r.status_code == 200
    assert r.json() == {"status": "ok", "commit": "0123456"}
    assert r.headers["content-type"].startswith("application/json")


def test_health_commit_unknown_when_unset(client, monkeypatch):
    monkeypatch.delenv("RENDER_GIT_COMMIT", raising=False)
    assert client.get("/health").json() == {"status": "ok", "commit": "unknown"}


def test_health_head_is_200_with_empty_body(client):
    r = client.head("/health")
    assert r.status_code == 200
    assert r.content == b""
    assert "allow" not in r.headers


def test_health_needs_no_auth_and_any_host(client):
    # No Authorization header, odd Host and a bogus bearer: all ignored.
    assert (
        client.get("/health", headers={"Host": "qa-unknown-tenant.example"}).status_code
        == 200
    )
    assert (
        client.get("/health", headers={"Authorization": "Bearer not-a-jwt"}).status_code
        == 200
    )


def test_health_does_not_touch_database(client):
    # _no_real_db would raise (500) if /health reached for a client.
    assert client.get("/health").status_code == 200


def test_health_no_redirect(client):
    r = client.get("/health", follow_redirects=False)
    assert r.status_code == 200


def test_health_with_cors_origin_not_blocked(client):
    r = client.get("/health", headers={"Origin": "https://not-allowed.example"})
    assert r.status_code == 200


def test_other_routes_still_require_auth(client):
    # Sanity: the bypass is specific to health; a normal route still 401s.
    assert client.get("/members").status_code == 401


# --- /health/ready ---------------------------------------------------------------


class _Query:
    def __init__(self, calls, raise_exc=None, block=None):
        self.calls, self.raise_exc, self.block = calls, raise_exc, block

    def select(self, *a, **k):
        self.calls.append(("select", a))
        return self

    def limit(self, n):
        self.calls.append(("limit", n))
        return self

    def execute(self):
        if self.block is not None:
            self.block.wait(5)
        if self.raise_exc is not None:
            raise self.raise_exc


class _Client:
    def __init__(self, **kw):
        self.calls = []
        self.kw = kw

    def table(self, name):
        self.calls.append(("table", name))
        return _Query(self.calls, **self.kw)


def test_ready_ok(client, monkeypatch):
    fake = _Client()
    monkeypatch.setattr(auth, "get_admin_client", lambda: fake)
    r = client.get("/health/ready")
    assert r.status_code == 200
    assert r.json() == {"status": "ready"}
    assert ("limit", 0) in fake.calls  # reads no rows
    assert client.head("/health/ready").status_code == 200
    assert client.head("/health/ready").content == b""


def test_ready_db_raises(client, monkeypatch, caplog):
    monkeypatch.setattr(
        auth, "get_admin_client", lambda: _Client(raise_exc=RuntimeError(SECRET))
    )
    with caplog.at_level(logging.ERROR, logger="gym_os.health"):
        r = client.get("/health/ready")
    assert r.status_code == 503
    assert r.json() == {"status": "degraded", "db": "down"}
    for leak in ("hunter2", "postgres", "db.internal", "6543", "15.8", "RuntimeError"):
        assert leak not in r.text
    assert SECRET in caplog.text  # logged server-side


def test_ready_client_creation_fails(client, monkeypatch):
    def _missing():
        raise RuntimeError("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set")

    monkeypatch.setattr(auth, "get_admin_client", _missing)
    r = client.get("/health/ready")
    assert r.status_code == 503
    assert "SUPABASE" not in r.text


def test_ready_db_timeout(client, monkeypatch):
    release = threading.Event()
    monkeypatch.setattr(health, "READY_TIMEOUT_SECONDS", 0.2)
    monkeypatch.setattr(auth, "get_admin_client", lambda: _Client(block=release))
    try:
        r = client.get("/health/ready")
        assert r.status_code == 503
        assert r.json() == {"status": "degraded", "db": "down"}
    finally:
        release.set()


def test_ready_needs_no_auth(client, monkeypatch):
    monkeypatch.setattr(auth, "get_admin_client", lambda: _Client())
    r = client.get("/health/ready", headers={"Host": "qa-unknown-tenant.example"})
    assert r.status_code == 200


# --- access-log filter -----------------------------------------------------------


def _access_record(path, status=200, method="GET"):
    return logging.LogRecord(
        "uvicorn.access",
        logging.INFO,
        __file__,
        0,
        '%s - "%s %s HTTP/%s" %d',
        ("1.2.3.4:5", method, path, "1.1", status),
        None,
    )


@pytest.mark.parametrize(
    "path,status,method",
    [
        ("/health", 200, "GET"),
        ("/health", 200, "HEAD"),
        ("/health/ready", 200, "GET"),
        ("/health/ready", 503, "GET"),
        ("/health?probe=1", 200, "GET"),
    ],
)
def test_filter_drops_health(path, status, method):
    assert (
        health.HealthAccessLogFilter().filter(_access_record(path, status, method))
        is False
    )


@pytest.mark.parametrize(
    "path",
    [
        "/members",
        "/members?q=health",
        "/healthz",
        "/health/",
        "/health/readyz",
        "/auth/me",
    ],
)
def test_filter_keeps_other_paths(path):
    assert health.HealthAccessLogFilter().filter(_access_record(path)) is True


def test_filter_keeps_records_without_expected_args():
    rec = logging.LogRecord(
        "uvicorn.access", logging.INFO, __file__, 0, "plain message", None, None
    )
    assert health.HealthAccessLogFilter().filter(rec) is True


def test_filter_installed_once_on_uvicorn_access():
    health.install_access_log_filter()
    health.install_access_log_filter()
    filters = [
        f
        for f in logging.getLogger("uvicorn.access").filters
        if isinstance(f, health.HealthAccessLogFilter)
    ]
    assert len(filters) == 1


def test_filter_end_to_end_with_real_handler():
    logger = logging.getLogger("uvicorn.access")
    seen = []

    class _H(logging.Handler):
        def emit(self, record):
            seen.append(record.getMessage())

    h = _H()
    logger.addHandler(h)
    old_level, old_prop = logger.level, logger.propagate
    logger.setLevel(logging.INFO)
    try:
        for path in ("/health", "/health/ready", "/members"):
            logger.info('%s - "%s %s HTTP/%s" %d', "1.2.3.4:5", "GET", path, "1.1", 200)
    finally:
        logger.removeHandler(h)
        logger.setLevel(old_level)
        logger.propagate = old_prop
    assert len(seen) == 1 and "/members" in seen[0]
