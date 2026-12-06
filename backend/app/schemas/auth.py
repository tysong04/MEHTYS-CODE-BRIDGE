import re
from typing import Optional
from pydantic import BaseModel, Field, field_validator

EMAIL_REGEX = re.compile(r"^[a-zA-Z0-9_.+-]+@[a-zA-Z0-9-]+\.[a-zA-Z0-9-.]+$")


class UserProfile(BaseModel):
    id: int
    name: str
    email: str
    created_at: str
    last_login_at: Optional[str] = None
    auth_provider: str = "local"
    avatar_url: Optional[str] = None


class GoogleOAuthStatusResponse(BaseModel):
    configured: bool
    provider: str = "google"
    login_url: str = "/api/auth/google/login"
    redirect_uri: str
    required_env_vars: list[str]
    message: str


class RegisterRequest(BaseModel):
    name: str = Field(..., min_length=2, max_length=100, description="Full name or display name")
    email: str = Field(..., description="Valid email address")
    password: str = Field(..., min_length=8, max_length=128, description="Secure password (minimum 8 characters)")

    @field_validator("email")
    @classmethod
    def validate_email_format(cls, v: str) -> str:
        v_clean = v.strip().lower()
        if not EMAIL_REGEX.match(v_clean):
            raise ValueError("Invalid email format. Please provide a valid email (e.g. user@example.com).")
        return v_clean


class LoginRequest(BaseModel):
    email: str = Field(..., description="Registered email address")
    password: str = Field(..., min_length=1, max_length=128, description="User password")

    @field_validator("email")
    @classmethod
    def validate_email_format(cls, v: str) -> str:
        v_clean = v.strip().lower()
        if not EMAIL_REGEX.match(v_clean):
            raise ValueError("Invalid email format.")
        return v_clean


class AuthResponse(BaseModel):
    user: UserProfile
    token: str
    token_type: str = "Bearer"
