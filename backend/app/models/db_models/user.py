import uuid
from dataclasses import dataclass
from datetime import datetime
from uuid import UUID

from fastapi_users.db import SQLAlchemyBaseUserTableUUID
from sqlalchemy import Boolean, ForeignKey, Integer, JSON, String, Text
from sqlalchemy.orm import relationship, Mapped, mapped_column

from app.constants import DEFAULT_TITLE_MODEL_ID
from app.models.types import (
    CustomEnvVarDict,
    PersonaDict,
    StreamActionDict,
)

from app.db.base_class import Base
from app.db.migration_helpers import uuid_server_default
from app.db.types import GUID, EncryptedString, UTCDateTime


@dataclass(frozen=True)
class AgentScope:
    workspace_id: UUID


class User(SQLAlchemyBaseUserTableUUID, Base):
    __tablename__ = "users"
    __allow_unmapped__ = True
    device_ids: frozenset[UUID]
    agent_token: bool = False
    # The chat an agent token's session runs in, for either kind of agent token.
    agent_chat_id: UUID | None = None
    # Set when the request's token is bound to one Docker workspace; users
    # loaded outside a request (automations, wakes, channel turns) have none.
    agent_scope: AgentScope | None = None

    id: Mapped[UUID] = mapped_column(
        GUID(),
        primary_key=True,
        default=uuid.uuid4,
        server_default=uuid_server_default(),
    )
    email: Mapped[str] = mapped_column(String(length=320), unique=True, nullable=False)
    hashed_password: Mapped[str] = mapped_column(String(length=256), nullable=False)
    is_active: Mapped[bool] = mapped_column(
        Boolean, default=True, server_default="true", nullable=False
    )
    is_superuser: Mapped[bool] = mapped_column(
        Boolean, default=False, server_default="false", nullable=False
    )
    is_verified: Mapped[bool] = mapped_column(
        Boolean, default=False, server_default="false", nullable=False
    )

    username: Mapped[str] = mapped_column(
        String(length=64), unique=True, nullable=False
    )
    verification_token: Mapped[str | None] = mapped_column(
        String(length=128), nullable=True
    )
    verification_token_expires: Mapped[datetime | None] = mapped_column(
        UTCDateTime(), nullable=True
    )
    reset_token: Mapped[str | None] = mapped_column(String(length=128), nullable=True)
    reset_token_expires: Mapped[datetime | None] = mapped_column(
        UTCDateTime(), nullable=True
    )
    chats = relationship("Chat", back_populates="user", cascade="all, delete-orphan")
    workspaces = relationship(
        "Workspace", back_populates="user", cascade="all, delete-orphan"
    )
    settings = relationship(
        "UserSettings",
        back_populates="user",
        uselist=False,
        cascade="all, delete-orphan",
    )
    refresh_tokens = relationship(
        "RefreshToken", back_populates="user", cascade="all, delete-orphan"
    )


class UserSettings(Base):
    __tablename__ = "user_settings"

    id: Mapped[UUID] = mapped_column(
        GUID(),
        primary_key=True,
        default=uuid.uuid4,
        server_default=uuid_server_default(),
    )
    user_id: Mapped[UUID] = mapped_column(
        GUID(), ForeignKey("users.id", ondelete="CASCADE"), nullable=False, unique=True
    )
    github_personal_access_token: Mapped[str | None] = mapped_column(
        EncryptedString, nullable=True
    )
    custom_instructions: Mapped[str | None] = mapped_column(Text, nullable=True)
    custom_env_vars: Mapped[list[CustomEnvVarDict] | None] = mapped_column(
        JSON, nullable=True
    )
    personas: Mapped[list[PersonaDict] | None] = mapped_column(JSON, nullable=True)
    stream_actions: Mapped[list[StreamActionDict] | None] = mapped_column(
        JSON, nullable=True
    )
    disabled_providers: Mapped[list[str] | None] = mapped_column(JSON, nullable=True)
    notifications_enabled: Mapped[bool] = mapped_column(
        Boolean, default=True, server_default="true", nullable=False
    )
    notify_permission_requests: Mapped[bool] = mapped_column(
        Boolean, default=True, server_default="true", nullable=False
    )
    notify_questions: Mapped[bool] = mapped_column(
        Boolean, default=True, server_default="true", nullable=False
    )
    notify_completions: Mapped[bool] = mapped_column(
        Boolean, default=True, server_default="true", nullable=False
    )
    notify_inbox_messages: Mapped[bool] = mapped_column(
        Boolean, default=True, server_default="true", nullable=False
    )
    notify_sub_threads: Mapped[bool] = mapped_column(
        Boolean, default=True, server_default="true", nullable=False
    )
    auto_steer_queued_messages: Mapped[bool] = mapped_column(
        Boolean, default=False, server_default="false", nullable=False
    )
    auto_archive_idle_days: Mapped[int | None] = mapped_column(Integer, nullable=True)
    title_model_id: Mapped[str] = mapped_column(
        String(128),
        default=DEFAULT_TITLE_MODEL_ID,
        server_default=DEFAULT_TITLE_MODEL_ID,
        nullable=False,
    )
    settings_version: Mapped[int] = mapped_column(
        Integer, default=0, server_default="0", nullable=False
    )
    user = relationship("User", back_populates="settings")
