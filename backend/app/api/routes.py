import logging
from typing import Optional
from urllib.parse import urlencode
import httpx
from fastapi import APIRouter, Depends, HTTPException, Header, Request, status
from fastapi.responses import RedirectResponse
from app.config import settings
from app.schemas.translation import (
    TranslationRequest,
    TranslationResponse,
    ProviderStatusResponse,
    ProviderTestRequest,
    ProviderTestResponse,
    HealthResponse,
)
from app.schemas.auth import (
    RegisterRequest,
    LoginRequest,
    AuthResponse,
    UserProfile,
    GoogleOAuthStatusResponse,
)
from app.schemas.execution import (
    ExecuteRequest,
    ExecuteResponse,
)
from app.services.auth_service import (
    register_user,
    authenticate_user,
    authenticate_google_user,
    get_user_from_token,
    invalidate_session,
    create_oauth_state,
    verify_oauth_state,
)
from app.services.execution_service import execute_python_code
from app.services.translation_service import TranslationService, get_translation_service
from app.services.translators.base import (
    ProviderUnavailableError,
    TranslationExecutionError,
)

logger = logging.getLogger("mtcb.api.routes")
router = APIRouter(prefix="/api")


def extract_bearer_token(authorization: Optional[str] = Header(None)) -> Optional[str]:
    """Helper to extract bearer token from Authorization header."""
    if not authorization:
        return None
    parts = authorization.split()
    if len(parts) == 2 and parts[0].lower() == "bearer":
        return parts[1].strip()
    return None


@router.post(
    "/auth/register",
    response_model=AuthResponse,
    status_code=status.HTTP_201_CREATED,
    tags=["Authentication"]
)
async def register(request: RegisterRequest) -> AuthResponse:
    """Register a new user account with secure password hashing."""
    try:
        data = register_user(request.name, request.email, request.password)
        return AuthResponse(
            user=UserProfile(**data["user"]),
            token=data["token"]
        )
    except ValueError as e:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={"message": str(e), "error_type": "RegistrationError"}
        )


@router.post(
    "/auth/login",
    response_model=AuthResponse,
    status_code=status.HTTP_200_OK,
    tags=["Authentication"]
)
async def login(request: LoginRequest) -> AuthResponse:
    """Authenticate with email and password to receive a session token."""
    try:
        data = authenticate_user(request.email, request.password)
        return AuthResponse(
            user=UserProfile(**data["user"]),
            token=data["token"]
        )
    except ValueError as e:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail={"message": str(e), "error_type": "AuthenticationError"}
        )


@router.post(
    "/auth/logout",
    status_code=status.HTTP_200_OK,
    tags=["Authentication"]
)
async def logout(token: Optional[str] = Depends(extract_bearer_token)):
    """Invalidate session token."""
    if token:
        invalidate_session(token)
    return {"status": "success", "message": "Logged out successfully."}


@router.get(
    "/auth/me",
    response_model=UserProfile,
    status_code=status.HTTP_200_OK,
    tags=["Authentication"]
)
async def get_current_user_profile(token: Optional[str] = Depends(extract_bearer_token)) -> UserProfile:
    """Retrieve profile for the authenticated session."""
    if not token:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail={"message": "Authorization token required.", "error_type": "Unauthorized"}
        )
    user = get_user_from_token(token)
    if not user:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail={"message": "Session expired or invalid. Please log in again.", "error_type": "SessionExpired"}
        )
    return UserProfile(**user)


def _is_google_oauth_configured() -> bool:
    return bool(
        settings.GOOGLE_CLIENT_ID
        and settings.GOOGLE_CLIENT_ID.strip()
        and settings.GOOGLE_CLIENT_SECRET
        and settings.GOOGLE_CLIENT_SECRET.strip()
    )


def _resolve_google_redirect_uri(request: Request) -> str:
    if settings.GOOGLE_REDIRECT_URI and settings.GOOGLE_REDIRECT_URI.strip():
        return settings.GOOGLE_REDIRECT_URI.strip()
    forwarded_proto = request.headers.get("x-forwarded-proto")
    forwarded_host = request.headers.get("x-forwarded-host")
    if forwarded_host:
        proto = (forwarded_proto or request.url.scheme or "https").split(",")[0].strip()
        host = forwarded_host.split(",")[0].strip()
        return f"{proto}://{host}/api/auth/google/callback"
    return f"{str(request.base_url).rstrip('/')}/api/auth/google/callback"


def _resolve_frontend_base(request: Request) -> str:
    if settings.FRONTEND_URL and settings.FRONTEND_URL.strip():
        return settings.FRONTEND_URL.strip().rstrip("/")
    return ""


def _sanitize_next_path(next_path: Optional[str]) -> str:
    if not next_path or not isinstance(next_path, str):
        return "/"
    trimmed = next_path.strip()
    if not trimmed.startswith("/") or trimmed.startswith("//") or "\\" in trimmed:
        return "/"
    return trimmed


def _oauth_redirect(target_url: str) -> RedirectResponse:
    response = RedirectResponse(url=target_url, status_code=status.HTTP_302_FOUND)
    response.headers["Cache-Control"] = "no-store"
    response.headers["Pragma"] = "no-cache"
    return response


@router.get(
    "/auth/google/status",
    response_model=GoogleOAuthStatusResponse,
    status_code=status.HTTP_200_OK,
    tags=["Authentication"],
)
async def get_google_oauth_status(request: Request) -> GoogleOAuthStatusResponse:
    """Report whether Google OAuth 2.0 server credentials are configured."""
    configured = _is_google_oauth_configured()
    redirect_uri = _resolve_google_redirect_uri(request)
    return GoogleOAuthStatusResponse(
        configured=configured,
        provider="google",
        login_url="/api/auth/google/login",
        redirect_uri=redirect_uri,
        required_env_vars=["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"],
        message=(
            "Google OAuth 2.0 is configured and ready."
            if configured
            else "Google sign-in is not yet configured on this server. Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET to enable it."
        ),
    )


@router.get(
    "/auth/google/login",
    tags=["Authentication"],
)
async def google_oauth_login(request: Request, next: str = "/"):
    """Initiate secure Google OAuth 2.0 Authorization Code flow with CSRF state protection."""
    frontend_base = _resolve_frontend_base(request)
    if not _is_google_oauth_configured():
        return _oauth_redirect(f"{frontend_base}/login?auth_error=google_not_configured")

    safe_next = _sanitize_next_path(next)
    state = create_oauth_state(redirect_after=safe_next)
    redirect_uri = _resolve_google_redirect_uri(request)
    query = urlencode(
        {
            "client_id": settings.GOOGLE_CLIENT_ID.strip(),
            "redirect_uri": redirect_uri,
            "response_type": "code",
            "scope": "openid email profile",
            "state": state,
            "access_type": "online",
            "prompt": "select_account",
        }
    )
    return _oauth_redirect(f"https://accounts.google.com/o/oauth2/v2/auth?{query}")


@router.get(
    "/auth/google/callback",
    tags=["Authentication"],
)
async def google_oauth_callback(
    request: Request,
    code: Optional[str] = None,
    state: Optional[str] = None,
    error: Optional[str] = None,
):
    """Handle Google OAuth 2.0 callback, verify CSRF state & email, and establish MTCB session."""
    frontend_base = _resolve_frontend_base(request)

    if error:
        err_code = "google_cancelled" if error == "access_denied" else "google_oauth_failed"
        return _oauth_redirect(f"{frontend_base}/login?auth_error={err_code}")

    if not _is_google_oauth_configured():
        return _oauth_redirect(f"{frontend_base}/login?auth_error=google_not_configured")

    state_payload = verify_oauth_state(state)
    if not state_payload:
        return _oauth_redirect(f"{frontend_base}/login?auth_error=invalid_oauth_state")

    if not code:
        return _oauth_redirect(f"{frontend_base}/login?auth_error=missing_auth_code")

    redirect_uri = _resolve_google_redirect_uri(request)
    try:
        async with httpx.AsyncClient(timeout=15.0) as client:
            token_resp = await client.post(
                "https://oauth2.googleapis.com/token",
                data={
                    "code": code,
                    "client_id": settings.GOOGLE_CLIENT_ID.strip(),
                    "client_secret": settings.GOOGLE_CLIENT_SECRET.strip(),
                    "redirect_uri": redirect_uri,
                    "grant_type": "authorization_code",
                },
                headers={"Accept": "application/json"},
            )
            if token_resp.status_code != 200:
                logger.warning("Google OAuth token exchange failed with status %s", token_resp.status_code)
                return _oauth_redirect(f"{frontend_base}/login?auth_error=token_exchange_failed")

            token_data = token_resp.json()
            access_token = token_data.get("access_token")
            if not access_token:
                return _oauth_redirect(f"{frontend_base}/login?auth_error=token_exchange_failed")

            userinfo_resp = await client.get(
                "https://openidconnect.googleapis.com/v1/userinfo",
                headers={"Authorization": f"Bearer {access_token}"},
            )
            if userinfo_resp.status_code != 200:
                logger.warning("Google OAuth userinfo failed with status %s", userinfo_resp.status_code)
                return _oauth_redirect(f"{frontend_base}/login?auth_error=userinfo_failed")

            profile = userinfo_resp.json()
    except httpx.HTTPError as exc:
        logger.warning("Google OAuth network error: %s", type(exc).__name__)
        return _oauth_redirect(f"{frontend_base}/login?auth_error=google_network_error")

    email_verified = bool(profile.get("email_verified", False))
    if not email_verified:
        return _oauth_redirect(f"{frontend_base}/login?auth_error=unverified_google_email")

    try:
        auth_result = authenticate_google_user(
            google_sub=str(profile.get("sub") or ""),
            email=str(profile.get("email") or ""),
            name=str(profile.get("name") or ""),
            avatar_url=profile.get("picture"),
            email_verified=email_verified,
        )
    except ValueError as exc:
        logger.warning("Google OAuth profile rejected: %s", str(exc))
        return _oauth_redirect(f"{frontend_base}/login?auth_error=google_profile_invalid")

    safe_next = _sanitize_next_path(state_payload.get("next"))
    return _oauth_redirect(f"{frontend_base}{safe_next}#auth_token={auth_result['token']}")


@router.post(
    "/execute",
    response_model=ExecuteResponse,
    status_code=status.HTTP_200_OK,
    tags=["Execution"]
)
async def execute_code(request: ExecuteRequest) -> ExecuteResponse:
    """
    Safely execute a code snippet in an isolated, resource-constrained sandbox.
    Currently supports Python via isolated subprocess. JavaScript is executed
    client-side in a Web Worker, but can be routed here as well.
    """
    lang = request.language.lower().strip()
    if lang == "python":
        res = execute_python_code(request.code, stdin_data=request.stdin or "")
        return ExecuteResponse(**res)
    else:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail={
                "message": f"Server-side execution is only configured for Python. JavaScript runs safely in the browser Web Worker.",
                "error_type": "UnsupportedExecutionLanguage"
            }
        )


@router.get("/health", response_model=HealthResponse, tags=["Health"])
async def health_check() -> HealthResponse:
    """Backend service health check."""
    return HealthResponse(
        status="healthy",
        version=settings.VERSION,
        app_name=settings.APP_NAME
    )


@router.get("/providers/status", response_model=ProviderStatusResponse, tags=["Provider"])
async def provider_status(
    service: TranslationService = Depends(get_translation_service)
) -> ProviderStatusResponse:
    """Check translation provider daemon connectivity and model availability."""
    return await service.get_status()


@router.post(
    "/providers/test",
    response_model=ProviderTestResponse,
    status_code=status.HTTP_200_OK,
    tags=["Provider"]
)
async def test_provider_connection(
    request: ProviderTestRequest,
    service: TranslationService = Depends(get_translation_service)
) -> ProviderTestResponse:
    """Test credentials, models, and connectivity for a user-specified provider without translating code."""
    return await service.test_provider(request)


@router.post(
    "/translate",
    response_model=TranslationResponse,
    status_code=status.HTTP_200_OK,
    tags=["Translation"],
    responses={
        400: {"description": "Invalid translation parameters"},
        422: {"description": "Validation error (e.g. empty code, identical languages)"},
        503: {"description": "Translation provider unavailable or model missing"},
        502: {"description": "Translation execution failed"},
    }
)
async def translate_code(
    request: TranslationRequest,
    service: TranslationService = Depends(get_translation_service)
) -> TranslationResponse:
    """
    Translate code snippet between supported languages.
    Ensures safe handling: untrusted user input is not executed.
    """
    try:
        response = await service.translate(request)
        return response
    except ProviderUnavailableError as e:
        logger.warning("Translation request failed: provider unavailable (%s)", e.message)
        raise HTTPException(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            detail={
                "message": e.message,
                "setup_instructions": e.setup_instructions,
                "error_type": "ProviderUnavailable"
            }
        )
    except TranslationExecutionError as e:
        logger.error("Translation execution failure: %s", str(e))
        err_type = getattr(e, "error_type", "TranslationExecutionError")
        err_msg = getattr(e, "message", str(e))
        can_switch = getattr(e, "can_switch_provider", False)
        status_code = status.HTTP_503_SERVICE_UNAVAILABLE if err_type == "ProviderBusy" else status.HTTP_502_BAD_GATEWAY
        raise HTTPException(
            status_code=status_code,
            detail={
                "message": err_msg,
                "error_type": err_type,
                "can_switch_provider": can_switch,
            }
        )
    except Exception as e:
        logger.exception("Unexpected error during translation: %s", type(e).__name__)
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail={
                "message": "An unexpected error occurred during translation.",
                "error_type": "InternalServerError"
            }
        )
