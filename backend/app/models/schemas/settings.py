import re
from datetime import datetime
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field, field_validator

from app.catalog import MODELS
from app.constants import DEFAULT_TITLE_MODEL_ID
from app.prompts.system_prompt import DEFAULT_PERSONA_NAME

MAX_DISABLED_PROVIDERS = 64
PROVIDER_KEY_PATTERN = re.compile(r"[a-z0-9-]+(:[a-z0-9.-]+)?")


class CustomEnvVar(BaseModel):
    key: str
    value: str


class Persona(BaseModel):
    name: str
    content: str


# A post-stream action button: runs `command` on `model_id` in a new sub-thread.
class StreamAction(BaseModel):
    label: str = Field(min_length=1, max_length=60)
    enabled: bool = True
    model_id: str = Field(min_length=1, max_length=200)
    command: str = Field(min_length=1, max_length=4000)
    persona_name: str = Field(default=DEFAULT_PERSONA_NAME, max_length=100)
    permission_mode: str = Field(default="bypassPermissions", max_length=50)
    thinking_mode: str = Field(default="high", max_length=50)


class UserSettingsBase(BaseModel):
    github_personal_access_token: str | None = None
    custom_instructions: str | None = None
    custom_env_vars: list[CustomEnvVar] | None = None
    personas: list[Persona] | None = None
    stream_actions: list[StreamAction] | None = None
    disabled_providers: list[str] = []
    notifications_enabled: bool = True
    notify_permission_requests: bool = True
    notify_questions: bool = True
    notify_completions: bool = True
    notify_inbox_messages: bool = True
    notify_sub_threads: bool = True
    auto_steer_queued_messages: bool = False
    auto_archive_idle_days: int | None = None
    title_model_id: str = Field(
        default=DEFAULT_TITLE_MODEL_ID, min_length=1, max_length=128
    )

    @field_validator(
        "custom_env_vars",
        "personas",
        "stream_actions",
        mode="before",
    )
    @classmethod
    def _normalize_json_lists(cls, value: object) -> object:
        if value is None:
            return None
        if isinstance(value, list):
            return value
        if isinstance(value, str):
            return []
        raise ValueError(f"Expected list or None, got {type(value).__name__}")

    @field_validator("disabled_providers", mode="before")
    @classmethod
    def _normalize_disabled_providers(cls, value: object) -> object:
        return [] if value is None else value


# Validated on write only: a stored id may leave MODELS in a later release and
# must still read back so the user can pick a new one.
class UserSettingsUpdate(UserSettingsBase):
    expected_version: int | None = Field(default=None, ge=0, le=2**63 - 1)
    auto_archive_idle_days: int | None = Field(default=None, ge=1, le=365)

    @field_validator("title_model_id")
    @classmethod
    def _validate_title_model(cls, value: str) -> str:
        if value not in MODELS:
            raise ValueError(f"Unknown model: {value}")
        return value

    @field_validator("disabled_providers")
    @classmethod
    def _validate_disabled_providers(cls, value: list[str]) -> list[str]:
        keys = sorted(set(value))
        if len(keys) > MAX_DISABLED_PROVIDERS:
            raise ValueError(
                f"At most {MAX_DISABLED_PROVIDERS} disabled providers are allowed"
            )
        for key in keys:
            if not PROVIDER_KEY_PATTERN.fullmatch(key):
                raise ValueError(f"Invalid provider key: {key!r}")
        return keys


class UserSettingsResponse(UserSettingsBase):
    model_config = ConfigDict(from_attributes=True)

    id: UUID
    user_id: UUID
    created_at: datetime
    updated_at: datetime
    settings_version: int = 0
