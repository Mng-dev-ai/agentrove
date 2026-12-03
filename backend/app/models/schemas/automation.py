from datetime import datetime
from typing import Literal, Self
from uuid import UUID
from zoneinfo import ZoneInfo

from croniter import croniter
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from app.models.schemas.channel import ChannelMemberCreate
from app.models.types import PermissionMode
from app.prompts.system_prompt import DEFAULT_PERSONA_NAME


def validate_cron_expression(value: str) -> str:
    # Syntax-only: whether the expression still has a future occurrence is
    # timezone-dependent (calendar-constrained and year-bounded crons), so
    # that check lives in AutomationService._compute_next_run_validated,
    # where the automation's zone is known.
    if not croniter.is_valid(value):
        raise ValueError("Invalid cron expression")
    return value


def validate_timezone_name(value: str) -> str:
    try:
        ZoneInfo(value)
    except (KeyError, ValueError) as e:
        raise ValueError("Unknown timezone") from e
    return value


def validate_one_target(
    chat_id: UUID | None,
    channel_id: UUID | None,
    channel_members: list[ChannelMemberCreate] | None,
) -> None:
    if sum(target is not None for target in (chat_id, channel_id, channel_members)) > 1:
        raise ValueError("Set at most one of chat_id, channel_id and channel_members")


class AutomationBase(BaseModel):
    name: str = Field(..., min_length=1, max_length=255)
    prompt: str = Field(..., min_length=1, max_length=100000)
    model_id: str = Field(..., min_length=1, max_length=255)
    cron_expression: str | None = Field(None, min_length=1, max_length=128)
    run_at: datetime | None = None
    timezone: str = Field("UTC", min_length=1, max_length=64)
    permission_mode: PermissionMode = "bypassPermissions"
    thinking_mode: str | None = Field(None, max_length=50)
    worktree: bool = False
    selected_persona_name: str = Field(DEFAULT_PERSONA_NAME, max_length=100)
    enabled: bool = True

    @field_validator("cron_expression")
    @classmethod
    def check_cron_expression(cls, value: str | None) -> str | None:
        return None if value is None else validate_cron_expression(value)

    @field_validator("timezone")
    @classmethod
    def check_timezone(cls, value: str) -> str:
        return validate_timezone_name(value)


class AutomationCreate(AutomationBase):
    workspace_id: UUID
    channel_members: list[ChannelMemberCreate] | None = Field(None, min_length=1)
    chat_id: UUID | None = None
    channel_id: UUID | None = None

    @model_validator(mode="after")
    def check_one_schedule(self) -> Self:
        if (self.cron_expression is None) == (self.run_at is None):
            raise ValueError("Set exactly one of cron_expression and run_at")
        return self

    @model_validator(mode="after")
    def check_one_target(self) -> Self:
        validate_one_target(self.chat_id, self.channel_id, self.channel_members)
        return self


class AutomationUpdate(BaseModel):
    name: str | None = Field(None, min_length=1, max_length=255)
    prompt: str | None = Field(None, min_length=1, max_length=100000)
    model_id: str | None = Field(None, min_length=1, max_length=255)
    workspace_id: UUID | None = None
    channel_members: list[ChannelMemberCreate] | None = Field(None, min_length=1)
    chat_id: UUID | None = None
    channel_id: UUID | None = None
    cron_expression: str | None = Field(None, min_length=1, max_length=128)
    run_at: datetime | None = None
    timezone: str | None = Field(None, min_length=1, max_length=64)
    permission_mode: PermissionMode | None = None
    thinking_mode: str | None = Field(None, max_length=50)
    worktree: bool | None = None
    selected_persona_name: str | None = Field(None, min_length=1, max_length=100)
    enabled: bool | None = None

    @field_validator(
        "name",
        "prompt",
        "model_id",
        "workspace_id",
        "cron_expression",
        "run_at",
        "timezone",
        "permission_mode",
        "worktree",
        "selected_persona_name",
        "enabled",
        mode="before",
    )
    @classmethod
    def reject_explicit_null(cls, value: object) -> object:
        # None here can only mean an explicit JSON null (validators don't run
        # for omitted fields): these columns are non-nullable, reject it.
        if value is None:
            raise ValueError("Field cannot be null")
        return value

    @field_validator("cron_expression")
    @classmethod
    def check_cron_expression(cls, value: str | None) -> str | None:
        return None if value is None else validate_cron_expression(value)

    @field_validator("timezone")
    @classmethod
    def check_timezone(cls, value: str | None) -> str | None:
        return None if value is None else validate_timezone_name(value)

    @model_validator(mode="after")
    def check_one_schedule(self) -> Self:
        if self.cron_expression is not None and self.run_at is not None:
            raise ValueError("Set only one of cron_expression and run_at")
        return self

    @model_validator(mode="after")
    def check_one_target(self) -> Self:
        # Only within the request; the service checks the merged row.
        validate_one_target(self.chat_id, self.channel_id, self.channel_members)
        return self


class AutomationChannelMember(BaseModel):
    model_id: str
    display_name: str | None = None
    permission_mode: str | None = None
    persona: str | None = None
    thinking_mode: str | None = None


class Automation(BaseModel):
    # Read model (not AutomationBase): skip write validators so stored rows
    # survive later rule drift — same pattern as Workspace.
    model_config = ConfigDict(from_attributes=True)

    id: UUID
    user_id: UUID
    workspace_id: UUID
    channel_members: list[AutomationChannelMember] | None = None
    chat_id: UUID | None = None
    channel_id: UUID | None = None
    target_title: str | None = None
    name: str
    prompt: str
    model_id: str
    cron_expression: str | None
    timezone: str
    permission_mode: str
    thinking_mode: str | None = None
    worktree: bool
    selected_persona_name: str
    enabled: bool
    next_run_at: datetime
    last_run_at: datetime | None = None
    created_at: datetime
    updated_at: datetime


class AutomationRunResponse(BaseModel):
    chat_id: UUID | None = None
    channel_id: UUID | None = None
    status: Literal["started", "queued", "already_pending"] = "started"
