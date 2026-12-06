import pytest
from urllib.parse import urlparse, parse_qs
from fastapi.testclient import TestClient
from app.main import app
from app.config import settings
from app.services.auth_service import init_db, get_db_connection, create_oauth_state

client = TestClient(app)


@pytest.fixture(autouse=True)
def setup_database():
    init_db()
    conn = get_db_connection()
    try:
        with conn:
            conn.execute("DELETE FROM sessions;")
            conn.execute("DELETE FROM users;")
    finally:
        conn.close()


def test_register_and_login_flow():
    # Register a new user
    email = "developer@example.com"
    reg_res = client.post(
        "/api/auth/register",
        json={"name": "Dev User", "email": email, "password": "SuperSecretPassword123!"}
    )
    assert reg_res.status_code == 201
    reg_data = reg_res.json()
    assert reg_data["user"]["email"] == email
    assert reg_data["user"]["name"] == "Dev User"
    assert "token" in reg_data
    token = reg_data["token"]

    # Retrieve profile using bearer token
    me_res = client.get("/api/auth/me", headers={"Authorization": f"Bearer {token}"})
    assert me_res.status_code == 200
    assert me_res.json()["email"] == email

    # Login with valid credentials
    login_res = client.post(
        "/api/auth/login",
        json={"email": email, "password": "SuperSecretPassword123!"}
    )
    assert login_res.status_code == 200
    login_token = login_res.json()["token"]

    # Logout
    logout_res = client.post(
        "/api/auth/logout",
        headers={"Authorization": f"Bearer {login_token}"}
    )
    assert logout_res.status_code == 200

    # Token should now be invalid
    invalid_me = client.get("/api/auth/me", headers={"Authorization": f"Bearer {login_token}"})
    assert invalid_me.status_code == 401


def test_register_duplicate_email():
    email = "duplicate@example.com"
    client.post(
        "/api/auth/register",
        json={"name": "First User", "email": email, "password": "Password123!"}
    )
    res = client.post(
        "/api/auth/register",
        json={"name": "Second User", "email": email, "password": "Password123!"}
    )
    assert res.status_code == 400
    assert "already exists" in res.json()["detail"]["message"]


def test_login_invalid_password():
    email = "security_test@example.com"
    client.post(
        "/api/auth/register",
        json={"name": "Sec User", "email": email, "password": "CorrectPassword123!"}
    )
    res = client.post(
        "/api/auth/login",
        json={"email": email, "password": "WrongPassword999!"}
    )
    assert res.status_code == 401
    assert "Invalid email or password" in res.json()["detail"]["message"]


def test_google_oauth_status_unconfigured(monkeypatch):
    monkeypatch.setattr(settings, "GOOGLE_CLIENT_ID", None)
    monkeypatch.setattr(settings, "GOOGLE_CLIENT_SECRET", None)
    res = client.get("/api/auth/google/status")
    assert res.status_code == 200
    data = res.json()
    assert data["configured"] is False
    assert data["provider"] == "google"
    assert "GOOGLE_CLIENT_ID" in data["required_env_vars"]
    assert "GOOGLE_CLIENT_SECRET" in data["required_env_vars"]


def test_google_oauth_login_when_unconfigured_redirects_cleanly(monkeypatch):
    monkeypatch.setattr(settings, "GOOGLE_CLIENT_ID", None)
    monkeypatch.setattr(settings, "GOOGLE_CLIENT_SECRET", None)
    res = client.get("/api/auth/google/login", follow_redirects=False)
    assert res.status_code == 302
    assert res.headers["location"].endswith("/login?auth_error=google_not_configured")


def test_google_oauth_status_configured_and_login_redirect(monkeypatch):
    monkeypatch.setattr(settings, "GOOGLE_CLIENT_ID", "test-client-id-123")
    monkeypatch.setattr(settings, "GOOGLE_CLIENT_SECRET", "super-secret-value-xyz")
    status_res = client.get("/api/auth/google/status")
    assert status_res.status_code == 200
    assert status_res.json()["configured"] is True

    login_res = client.get("/api/auth/google/login?next=/account", follow_redirects=False)
    assert login_res.status_code == 302
    loc = login_res.headers["location"]
    assert loc.startswith("https://accounts.google.com/o/oauth2/v2/auth?")
    assert "super-secret-value-xyz" not in loc
    parsed = parse_qs(urlparse(loc).query)
    assert parsed["client_id"] == ["test-client-id-123"]
    assert parsed["response_type"] == ["code"]
    assert parsed["scope"] == ["openid email profile"]
    assert len(parsed["state"][0]) > 10


def test_google_oauth_callback_cancelled_and_invalid_state(monkeypatch):
    monkeypatch.setattr(settings, "GOOGLE_CLIENT_ID", "test-client-id-123")
    monkeypatch.setattr(settings, "GOOGLE_CLIENT_SECRET", "super-secret-value-xyz")

    cancelled = client.get("/api/auth/google/callback?error=access_denied", follow_redirects=False)
    assert cancelled.status_code == 302
    assert "/login?auth_error=google_cancelled" in cancelled.headers["location"]

    invalid_state = client.get("/api/auth/google/callback?code=abc&state=tampered.state", follow_redirects=False)
    assert invalid_state.status_code == 302
    assert "/login?auth_error=invalid_oauth_state" in invalid_state.headers["location"]


def test_google_oauth_callback_creates_account_links_local_and_blocks_password_login(monkeypatch):
    import app.api.routes as routes_module

    monkeypatch.setattr(settings, "GOOGLE_CLIENT_ID", "test-client-id-123")
    monkeypatch.setattr(settings, "GOOGLE_CLIENT_SECRET", "super-secret-value-xyz")

    mock_profile = {
        "sub": "google-sub-98765",
        "email": "oauth.dev@example.com",
        "email_verified": True,
        "name": "OAuth Developer",
        "picture": "https://example.com/avatar.png",
    }

    class FakeResponse:
        def __init__(self, status_code, payload):
            self.status_code = status_code
            self._payload = payload

        def json(self):
            return self._payload

    class FakeAsyncClient:
        def __init__(self, *args, **kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, exc_type, exc, tb):
            return False

        async def post(self, url, **kwargs):
            return FakeResponse(200, {"access_token": "fake-google-access-token"})

        async def get(self, url, **kwargs):
            return FakeResponse(200, mock_profile)

    monkeypatch.setattr(routes_module.httpx, "AsyncClient", FakeAsyncClient)

    state = create_oauth_state("/")
    cb_res = client.get(f"/api/auth/google/callback?code=auth-code-1&state={state}", follow_redirects=False)
    assert cb_res.status_code == 302
    loc = cb_res.headers["location"]
    assert loc.startswith("/#auth_token=")
    token = loc.split("#auth_token=", 1)[1]

    me_res = client.get("/api/auth/me", headers={"Authorization": f"Bearer {token}"})
    assert me_res.status_code == 200
    profile = me_res.json()
    assert profile["email"] == "oauth.dev@example.com"
    assert profile["name"] == "OAuth Developer"
    assert profile["auth_provider"] == "google"
    assert profile["avatar_url"] == "https://example.com/avatar.png"

    # Google-only account cannot log in via empty/guessed local password
    pwd_res = client.post(
        "/api/auth/login",
        json={"email": "oauth.dev@example.com", "password": "SomePassword123!"},
    )
    assert pwd_res.status_code == 401
    assert "Continue with Google" in pwd_res.json()["detail"]["message"]

    # Verified email matching existing local user safely links accounts to 'local+google'
    client.post(
        "/api/auth/register",
        json={"name": "Local First", "email": "mixed@example.com", "password": "Password123!"},
    )
    mock_profile["sub"] = "google-sub-mixed"
    mock_profile["email"] = "mixed@example.com"
    state2 = create_oauth_state("/account")
    cb_res2 = client.get(f"/api/auth/google/callback?code=auth-code-2&state={state2}", follow_redirects=False)
    assert cb_res2.status_code == 302
    assert cb_res2.headers["location"].startswith("/account#auth_token=")
    token2 = cb_res2.headers["location"].split("#auth_token=", 1)[1]
    me_res2 = client.get("/api/auth/me", headers={"Authorization": f"Bearer {token2}"})
    assert me_res2.status_code == 200
    assert me_res2.json()["auth_provider"] == "local+google"


def test_google_oauth_callback_rejects_unverified_email(monkeypatch):
    import app.api.routes as routes_module

    monkeypatch.setattr(settings, "GOOGLE_CLIENT_ID", "test-client-id-123")
    monkeypatch.setattr(settings, "GOOGLE_CLIENT_SECRET", "super-secret-value-xyz")

    class FakeResponse:
        def __init__(self, status_code, payload):
            self.status_code = status_code
            self._payload = payload

        def json(self):
            return self._payload

    class FakeAsyncClient:
        def __init__(self, *args, **kwargs):
            pass

        async def __aenter__(self):
            return self

        async def __aexit__(self, exc_type, exc, tb):
            return False

        async def post(self, url, **kwargs):
            return FakeResponse(200, {"access_token": "fake-google-access-token"})

        async def get(self, url, **kwargs):
            return FakeResponse(200, {
                "sub": "google-sub-unverified",
                "email": "unverified@example.com",
                "email_verified": False,
                "name": "Unverified",
            })

    monkeypatch.setattr(routes_module.httpx, "AsyncClient", FakeAsyncClient)

    state = create_oauth_state("/")
    cb_res = client.get(f"/api/auth/google/callback?code=code-unv&state={state}", follow_redirects=False)
    assert cb_res.status_code == 302
    assert "/login?auth_error=unverified_google_email" in cb_res.headers["location"]
