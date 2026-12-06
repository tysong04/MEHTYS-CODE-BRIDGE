"""
MTCB Authentication Database and Security Service.
Uses Python standard library (sqlite3, hashlib, hmac, secrets) for zero-dependency,
cryptographically secure local + Google OAuth 2.0 authentication and sessions.
"""

import base64
import hashlib
import hmac
import json
import secrets
import sqlite3
import time
from datetime import datetime, timezone, timedelta
from pathlib import Path
from typing import Optional, Dict, Any

from app.config import settings

# Database path in backend/data/mtcb.db
DB_DIR = Path(__file__).resolve().parent.parent.parent / "data"
DB_PATH = DB_DIR / "mtcb.db"

# Security parameters
PBKDF2_ITERATIONS = 100_000
SALT_BYTES = 16
TOKEN_BYTES = 32
SESSION_EXPIRY_DAYS = 7
OAUTH_STATE_TTL_SECONDS = 600  # 10 minutes


def get_db_connection() -> sqlite3.Connection:
    """Create a thread-safe connection to SQLite with row-factory and WAL mode."""
    DB_DIR.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(DB_PATH), check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode = WAL;")
    conn.execute("PRAGMA foreign_keys = ON;")
    return conn


def init_db() -> None:
    """Initialize database tables for users and sessions, migrating columns cleanly."""
    conn = get_db_connection()
    try:
        with conn:
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS users (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    name TEXT NOT NULL,
                    email TEXT UNIQUE NOT NULL COLLATE NOCASE,
                    password_hash TEXT NOT NULL DEFAULT '',
                    salt TEXT NOT NULL DEFAULT '',
                    auth_provider TEXT NOT NULL DEFAULT 'local',
                    google_sub TEXT,
                    avatar_url TEXT,
                    created_at TEXT NOT NULL,
                    last_login_at TEXT
                );
                """
            )
            # Safe schema migration for existing DBs created before OAuth support
            existing_cols = {
                row["name"] for row in conn.execute("PRAGMA table_info(users);").fetchall()
            }
            if "auth_provider" not in existing_cols:
                conn.execute("ALTER TABLE users ADD COLUMN auth_provider TEXT NOT NULL DEFAULT 'local';")
            if "google_sub" not in existing_cols:
                conn.execute("ALTER TABLE users ADD COLUMN google_sub TEXT;")
            if "avatar_url" not in existing_cols:
                conn.execute("ALTER TABLE users ADD COLUMN avatar_url TEXT;")

            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS sessions (
                    token TEXT PRIMARY KEY,
                    user_id INTEGER NOT NULL,
                    created_at TEXT NOT NULL,
                    expires_at TEXT NOT NULL,
                    FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
                );
                """
            )
            conn.execute("CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);")
            conn.execute("CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);")
            conn.execute("CREATE UNIQUE INDEX IF NOT EXISTS idx_users_google_sub ON users(google_sub) WHERE google_sub IS NOT NULL;")
    finally:
        conn.close()


def hash_password(password: str, salt_hex: Optional[str] = None) -> tuple[str, str]:
    """
    Hash a password using PBKDF2-HMAC-SHA256 with 100k rounds and a cryptographic salt.
    Returns (password_hash_hex, salt_hex).
    """
    if salt_hex is None:
        salt = secrets.token_bytes(SALT_BYTES)
        salt_hex = salt.hex()
    else:
        salt = bytes.fromhex(salt_hex)

    derived = hashlib.pbkdf2_hmac(
        "sha256",
        password.encode("utf-8"),
        salt,
        PBKDF2_ITERATIONS
    )
    return derived.hex(), salt_hex


def verify_password(password: str, password_hash: str, salt_hex: str) -> bool:
    """Verify password in constant time to prevent timing attacks."""
    if not password_hash or not salt_hex:
        return False
    computed_hash, _ = hash_password(password, salt_hex)
    return secrets.compare_digest(computed_hash, password_hash)


def _create_session_for_user(conn: sqlite3.Connection, user_id: int, now_iso: str) -> str:
    token = secrets.token_urlsafe(TOKEN_BYTES)
    expires_at = (datetime.now(timezone.utc) + timedelta(days=SESSION_EXPIRY_DAYS)).isoformat()
    conn.execute(
        """
        INSERT INTO sessions (token, user_id, created_at, expires_at)
        VALUES (?, ?, ?, ?);
        """,
        (token, user_id, now_iso, expires_at)
    )
    return token


def register_user(name: str, email: str, password: str) -> Dict[str, Any]:
    """Register a new local user and create an initial session token."""
    name = name.strip()
    email = email.strip().lower()

    if not name or len(name) < 2:
        raise ValueError("Name must be at least 2 characters long.")
    if not email or "@" not in email or "." not in email:
        raise ValueError("Please provide a valid email address.")
    if not password or len(password) < 8:
        raise ValueError("Password must be at least 8 characters long.")

    pw_hash, salt_hex = hash_password(password)
    now_iso = datetime.now(timezone.utc).isoformat()

    conn = get_db_connection()
    try:
        with conn:
            cursor = conn.cursor()
            cursor.execute(
                """
                INSERT INTO users (name, email, password_hash, salt, auth_provider, created_at, last_login_at)
                VALUES (?, ?, ?, ?, 'local', ?, ?);
                """,
                (name, email, pw_hash, salt_hex, now_iso, now_iso)
            )
            user_id = cursor.lastrowid
            token = _create_session_for_user(conn, user_id, now_iso)

            return {
                "user": {
                    "id": user_id,
                    "name": name,
                    "email": email,
                    "auth_provider": "local",
                    "avatar_url": None,
                    "created_at": now_iso,
                    "last_login_at": now_iso,
                },
                "token": token,
            }
    except sqlite3.IntegrityError:
        raise ValueError(f"An account with email '{email}' already exists.")
    finally:
        conn.close()


def authenticate_user(email: str, password: str) -> Dict[str, Any]:
    """Authenticate a local user by email and password, creating a new session token."""
    email = email.strip().lower()
    conn = get_db_connection()
    try:
        cursor = conn.cursor()
        cursor.execute(
            "SELECT id, name, email, password_hash, salt, auth_provider, avatar_url, created_at FROM users WHERE email = ?;",
            (email,)
        )
        row = cursor.fetchone()
        if not row:
            raise ValueError("Invalid email or password.")

        if not row["password_hash"] or not row["salt"]:
            raise ValueError("This account uses Google Sign-In. Please click 'Continue with Google'.")

        if not verify_password(password, row["password_hash"], row["salt"]):
            raise ValueError("Invalid email or password.")

        now_iso = datetime.now(timezone.utc).isoformat()
        with conn:
            conn.execute("UPDATE users SET last_login_at = ? WHERE id = ?;", (now_iso, row["id"]))
            token = _create_session_for_user(conn, row["id"], now_iso)

        return {
            "user": {
                "id": row["id"],
                "name": row["name"],
                "email": row["email"],
                "auth_provider": row["auth_provider"] or "local",
                "avatar_url": row["avatar_url"],
                "created_at": row["created_at"],
                "last_login_at": now_iso,
            },
            "token": token,
        }
    finally:
        conn.close()


def authenticate_google_user(
    google_sub: str,
    email: str,
    name: str,
    avatar_url: Optional[str] = None,
    email_verified: bool = False,
) -> Dict[str, Any]:
    """
    Create or associate a user account from a verified Google OAuth 2.0 identity
    and issue a secure MTCB session token.
    """
    if not google_sub or not google_sub.strip():
        raise ValueError("Google user identifier (sub) is missing.")
    if not email or "@" not in email:
        raise ValueError("Verified Google email address is missing.")
    if not email_verified:
        raise ValueError("Your Google email address must be verified before signing in.")

    google_sub = google_sub.strip()
    email = email.strip().lower()
    display_name = (name or email.split("@")[0]).strip()
    now_iso = datetime.now(timezone.utc).isoformat()

    conn = get_db_connection()
    try:
        with conn:
            cursor = conn.cursor()
            # 1. Lookup by immutable Google `sub`
            cursor.execute(
                "SELECT id, name, email, auth_provider, avatar_url, created_at FROM users WHERE google_sub = ?;",
                (google_sub,),
            )
            row = cursor.fetchone()

            if row:
                user_id = row["id"]
                created_at = row["created_at"]
                provider = row["auth_provider"] or "google"
                final_name = row["name"] or display_name
                final_avatar = avatar_url or row["avatar_url"]
                conn.execute(
                    "UPDATE users SET last_login_at = ?, avatar_url = ? WHERE id = ?;",
                    (now_iso, final_avatar, user_id),
                )
            else:
                # 2. Check existing user by verified email to safely associate account
                cursor.execute(
                    "SELECT id, name, email, auth_provider, avatar_url, created_at FROM users WHERE email = ?;",
                    (email,),
                )
                email_row = cursor.fetchone()
                if email_row:
                    user_id = email_row["id"]
                    created_at = email_row["created_at"]
                    provider = "google" if email_row["auth_provider"] == "google" else "local+google"
                    final_name = email_row["name"] or display_name
                    final_avatar = avatar_url or email_row["avatar_url"]
                    conn.execute(
                        """
                        UPDATE users
                        SET google_sub = ?, auth_provider = ?, avatar_url = ?, last_login_at = ?
                        WHERE id = ?;
                        """,
                        (google_sub, provider, final_avatar, now_iso, user_id),
                    )
                else:
                    # 3. Create new Google OAuth user (no local password)
                    provider = "google"
                    final_name = display_name
                    final_avatar = avatar_url
                    cursor.execute(
                        """
                        INSERT INTO users (name, email, password_hash, salt, auth_provider, google_sub, avatar_url, created_at, last_login_at)
                        VALUES (?, ?, '', '', 'google', ?, ?, ?, ?);
                        """,
                        (final_name, email, google_sub, final_avatar, now_iso, now_iso),
                    )
                    user_id = cursor.lastrowid
                    created_at = now_iso

            token = _create_session_for_user(conn, user_id, now_iso)
            return {
                "user": {
                    "id": user_id,
                    "name": final_name,
                    "email": email,
                    "auth_provider": provider,
                    "avatar_url": final_avatar,
                    "created_at": created_at,
                    "last_login_at": now_iso,
                },
                "token": token,
            }
    finally:
        conn.close()


def get_user_from_token(token: str) -> Optional[Dict[str, Any]]:
    """Retrieve user details for a valid, non-expired session token."""
    if not token:
        return None

    conn = get_db_connection()
    try:
        cursor = conn.cursor()
        now_iso = datetime.now(timezone.utc).isoformat()
        cursor.execute(
            """
            SELECT u.id, u.name, u.email, u.auth_provider, u.avatar_url, u.created_at, u.last_login_at, s.expires_at
            FROM sessions s
            JOIN users u ON s.user_id = u.id
            WHERE s.token = ? AND s.expires_at > ?;
            """,
            (token, now_iso)
        )
        row = cursor.fetchone()
        if not row:
            return None

        return {
            "id": row["id"],
            "name": row["name"],
            "email": row["email"],
            "auth_provider": row["auth_provider"] or "local",
            "avatar_url": row["avatar_url"],
            "created_at": row["created_at"],
            "last_login_at": row["last_login_at"]
        }
    finally:
        conn.close()


def invalidate_session(token: str) -> bool:
    """Invalidate a session on logout."""
    if not token:
        return False
    conn = get_db_connection()
    try:
        with conn:
            cursor = conn.cursor()
            cursor.execute("DELETE FROM sessions WHERE token = ?;", (token,))
            return cursor.rowcount > 0
    finally:
        conn.close()


def create_oauth_state(redirect_after: str = "/") -> str:
    """Generate a short-lived HMAC-signed CSRF state parameter for OAuth 2.0."""
    payload = {
        "nonce": secrets.token_urlsafe(16),
        "ts": int(time.time()),
        "next": redirect_after,
    }
    raw = json.dumps(payload, separators=(",", ":")).encode("utf-8")
    b64 = base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")
    sig = hmac.new(settings.OAUTH_STATE_SECRET.encode("utf-8"), b64.encode("ascii"), hashlib.sha256).hexdigest()
    return f"{b64}.{sig}"


def verify_oauth_state(state: Optional[str]) -> Optional[Dict[str, Any]]:
    """Verify OAuth CSRF state signature and expiration."""
    if not state or "." not in state:
        return None
    try:
        b64, sig = state.split(".", 1)
        expected_sig = hmac.new(
            settings.OAUTH_STATE_SECRET.encode("utf-8"),
            b64.encode("ascii"),
            hashlib.sha256,
        ).hexdigest()
        if not hmac.compare_digest(sig, expected_sig):
            return None
        padded = b64 + "=" * (-len(b64) % 4)
        payload = json.loads(base64.urlsafe_b64decode(padded.encode("ascii")).decode("utf-8"))
        if int(time.time()) - int(payload.get("ts", 0)) > OAUTH_STATE_TTL_SECONDS:
            return None
        return payload
    except Exception:
        return None
