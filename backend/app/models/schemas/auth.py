from datetime import datetime
from typing import Annotated
from uuid import UUID

from fastapi_users import schemas
from pydantic import (
    BaseModel,
    ConfigDict,
    EmailStr,
    Field,
    StringConstraints,
    computed_field,
    field_validator,
)

from app.core.config import get_settings


class UserRead(schemas.BaseUser[UUID]):
    username: str

    @computed_field
    def email_verification_required(self) -> bool:
        return get_settings().REQUIRE_EMAIL_VERIFICATION


class UserCreate(schemas.BaseUserCreate):
    username: str
    password: str = Field(..., min_length=8)

    @field_validator("username")
    @classmethod
    def validate_username(cls, v: str) -> str:
        if not v:
            raise ValueError("Username is required")
        if len(v) < 3:
            raise ValueError("Username must be at least 3 characters long")
        if len(v) > 30:
            raise ValueError("Username must be less than 30 characters long")
        if not v.replace("_", "").isalnum():
            raise ValueError(
                "Username can only contain letters, numbers, and underscores"
            )
        if v.startswith("_") or v.endswith("_"):
            raise ValueError("Username cannot start or end with underscore")
        return v


class UserBase(BaseModel):
    email: EmailStr
    username: str


class UserOut(UserBase):
    model_config = ConfigDict(from_attributes=True)

    id: UUID
    is_verified: bool


class Token(BaseModel):
    access_token: str
    refresh_token: str
    token_type: str


class RefreshTokenRequest(BaseModel):
    refresh_token: str


class LogoutRequest(BaseModel):
    refresh_token: str


class PairingSecretOut(BaseModel):
    secret: str
    expires_at: datetime


class PairRequest(BaseModel):
    secret: str
    device_name: Annotated[
        str, StringConstraints(strip_whitespace=True, min_length=1, max_length=100)
    ]


class PairResponse(Token):
    device_id: UUID
    instance_id: UUID


class PairedDeviceOut(BaseModel):
    id: UUID
    name: str
    created_at: datetime
    last_used_at: datetime | None
    current: bool


class InstanceOut(BaseModel):
    instance_id: UUID
    max_upload_size: int
    max_video_size: int
    allowed_file_types: list[str]
    capabilities: list[str]
