import logging
from datetime import datetime, timezone
from typing import Any, cast
from uuid import UUID
from zoneinfo import ZoneInfo

from croniter import CroniterError, croniter
from sqlalchemy import Update, delete, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.catalog import MODELS
from app.models.db_models.automation import Automation
from app.models.db_models.user import User
from app.models.db_models.workspace import Workspace
from app.models.schemas.automation import (
    AutomationCreate,
    AutomationRunResponse,
    AutomationUpdate,
)
from app.models.schemas.channel import ChannelCreate, ChannelMemberCreate
from app.models.schemas.chat import ChatCreate, ChatRequest
from app.models.types import PermissionMode
from app.services.agent import AgentService
from app.services.channels.service import ChannelService, channel_service
from app.services.channels.engine import channel_engine
from app.services.chat import ChatService
from app.services.db import BaseDbService, SessionFactoryType
from app.services.exceptions import AutomationException, ErrorCode, ServiceException
from app.services.pairing import PairingService

logger = logging.getLogger(__name__)

# Changing these invalidates the cached next_run_at.
SCHEDULE_FIELDS = frozenset({"cron_expression", "timezone", "enabled"})


class AutomationService(BaseDbService[Automation]):
    def __init__(
        self,
        chat_service: ChatService,
        session_factory: SessionFactoryType | None = None,
    ) -> None:
        super().__init__(session_factory)
        self._chat_service = chat_service

    @staticmethod
    def compute_next_run(
        cron_expression: str, timezone_name: str, base: datetime | None = None
    ) -> datetime:
        # Evaluate the cron in the automation's own zone so "daily at 9am"
        # follows the user's wall clock (incl. DST), then store UTC for the
        # dispatch comparison.
        tz = ZoneInfo(timezone_name)
        base = datetime.now(tz) if base is None else base.astimezone(tz)
        it = croniter(cron_expression, base)
        next_local: datetime = it.get_next(datetime)
        # DST fall-back: during the repeated hour croniter can return a wall-clock
        # time that already elapsed before `base` (naive local time moves backward
        # while the UTC instant moves forward). Fire each wall-clock slot at most
        # once: skip candidates whose naive local time is not after base's.
        # Bounded: candidates advance monotonically in real time, so this scans
        # at most one repeated hour (~82ms worst case for an every-second cron,
        # once a year; 0.2ms for minute-level crons).
        while next_local.replace(tzinfo=None) <= base.replace(tzinfo=None):
            next_local = it.get_next(datetime)
        return next_local.astimezone(timezone.utc)

    def _compute_next_run_validated(
        self, cron_expression: str, timezone_name: str
    ) -> datetime:
        # The schema's croniter.is_valid check is syntax-only and timezone-blind:
        # whether a calendar-constrained or year-bounded expression still has a
        # future slot depends on the automation's own zone (a UTC-based probe
        # mis-judges around year boundaries), so the authoritative check is here.
        try:
            return self.compute_next_run(cron_expression, timezone_name)
        except CroniterError as e:
            raise AutomationException(
                "Cron expression has no future occurrence in its timezone",
                error_code=ErrorCode.VALIDATION_ERROR,
                details={"cron_expression": cron_expression},
                status_code=400,
            ) from e

    @staticmethod
    def _resolve_run_at(run_at: datetime, timezone_name: str) -> datetime:
        if run_at.tzinfo is None:
            tz = ZoneInfo(timezone_name)
            local = run_at.replace(tzinfo=tz)
            # A wall-clock time skipped by a DST jump doesn't survive the round trip.
            if (
                local.astimezone(timezone.utc).astimezone(tz).replace(tzinfo=None)
                != run_at
            ):
                raise AutomationException(
                    f"Time does not exist in {timezone_name}",
                    error_code=ErrorCode.VALIDATION_ERROR,
                    details={"run_at": run_at.isoformat()},
                    status_code=400,
                )
            run_at = local
        resolved = run_at.astimezone(timezone.utc)
        if resolved <= datetime.now(timezone.utc):
            raise AutomationException(
                "Scheduled time must be in the future",
                error_code=ErrorCode.VALIDATION_ERROR,
                details={"run_at": run_at.isoformat()},
                status_code=400,
            )
        return resolved

    @staticmethod
    def _validate_model(model_id: str) -> None:
        if model_id not in MODELS:
            raise AutomationException(
                "Unknown model",
                error_code=ErrorCode.VALIDATION_ERROR,
                details={"model_id": model_id},
                status_code=400,
            )

    @staticmethod
    def _run_model_ids(automation: Automation) -> list[str]:
        if automation.channel_members is None:
            return [automation.model_id]
        return [member["model_id"] for member in automation.channel_members]

    @staticmethod
    async def _validate_workspace(
        db: AsyncSession, workspace_id: UUID, user_id: UUID
    ) -> None:
        result = await db.execute(
            select(Workspace.id).filter(
                Workspace.id == workspace_id,
                Workspace.user_id == user_id,
                Workspace.deleted_at.is_(None),
            )
        )
        if not result.one_or_none():
            raise AutomationException(
                "Workspace not found",
                error_code=ErrorCode.WORKSPACE_NOT_FOUND,
                details={"workspace_id": str(workspace_id)},
                status_code=404,
            )

    async def _get_owned(
        self, db: AsyncSession, automation_id: UUID, user: User
    ) -> Automation:
        result = await db.execute(
            select(Automation).filter(
                Automation.id == automation_id,
                Automation.user_id == user.id,
            )
        )
        automation: Automation | None = result.scalar_one_or_none()
        if not automation:
            raise AutomationException(
                "Automation not found",
                details={"automation_id": str(automation_id)},
                status_code=404,
            )
        self.require_agent_workspace(user, automation.workspace_id)
        return automation

    async def list_automations(self, user: User) -> list[Automation]:
        query = select(Automation).filter(Automation.user_id == user.id)
        workspace_id = self.agent_workspace_filter(user, None)
        if workspace_id is not None:
            query = query.filter(Automation.workspace_id == workspace_id)
        async with self.session_factory() as db:
            result = await db.execute(query.order_by(Automation.created_at.desc()))
            return list(result.scalars().all())

    async def create_automation(
        self, user: User, device_ids: frozenset[UUID], data: AutomationCreate
    ) -> Automation:
        self._validate_model(data.model_id)
        self.require_agent_workspace(user, data.workspace_id)
        async with self.write_session() as db:
            await self._validate_workspace(db, data.workspace_id, user.id)
            if data.channel_members is not None:
                ChannelService.member_settings(data.channel_members)
            if data.run_at is not None:
                next_run_at = self._resolve_run_at(data.run_at, data.timezone)
            else:
                assert data.cron_expression is not None
                next_run_at = self._compute_next_run_validated(
                    data.cron_expression, data.timezone
                )
            automation = Automation(
                user_id=user.id,
                device_ids=device_ids,
                **data.model_dump(exclude={"run_at"}),
                next_run_at=next_run_at,
            )
            db.add(automation)
            await db.commit()
            await db.refresh(automation)
            return automation

    async def update_automation(
        self,
        automation_id: UUID,
        user: User,
        device_ids: frozenset[UUID],
        data: AutomationUpdate,
    ) -> Automation:
        changes = data.model_dump(exclude_unset=True)
        run_at = changes.pop("run_at", None)
        async with self.write_session() as db:
            automation = await self._get_owned(db, automation_id, user)
            # A new-channel run never uses model_id, so a stale one must not block
            # its edits; it is checked again when switching back to a chat target.
            chat_target = (
                changes.get("channel_members", automation.channel_members) is None
            )
            if chat_target and changes.keys() & {"model_id", "channel_members"}:
                self._validate_model(changes.get("model_id", automation.model_id))
            if "workspace_id" in changes:
                self.require_agent_workspace(user, changes["workspace_id"])
                await self._validate_workspace(db, changes["workspace_id"], user.id)
            if data.channel_members is not None:
                ChannelService.member_settings(data.channel_members)
            automation.device_ids = PairingService.edited_device_ids(
                automation.device_ids,
                device_ids,
                changes.get("prompt", automation.prompt) == automation.prompt,
            )
            was_enabled = automation.enabled
            for field, value in changes.items():
                setattr(automation, field, value)
            if run_at is not None:
                automation.cron_expression = None
                automation.next_run_at = self._resolve_run_at(
                    run_at, automation.timezone
                )
                automation.last_run_at = None
            elif automation.cron_expression is not None:
                if SCHEDULE_FIELDS & changes.keys():
                    automation.next_run_at = self._compute_next_run_validated(
                        automation.cron_expression, automation.timezone
                    )
            elif (
                not was_enabled
                and automation.enabled
                and automation.next_run_at <= datetime.now(timezone.utc)
            ):
                raise AutomationException(
                    "Pick a new time",
                    error_code=ErrorCode.VALIDATION_ERROR,
                    status_code=400,
                )
            await db.commit()
            await db.refresh(automation)
            return automation

    async def delete_automation(self, automation_id: UUID, user: User) -> None:
        async with self.session_factory() as db:
            automation = await self._get_owned(db, automation_id, user)
            await db.delete(automation)
            await db.commit()

    async def run_automation(
        self, automation_id: UUID, user: User, device_ids: frozenset[UUID]
    ) -> AutomationRunResponse:
        # Manual "run now" — records last_run_at but leaves next_run_at alone so
        # the scheduled slot still fires. A one-time row is consumed instead.
        async with self.session_factory() as db:
            automation = await self._get_owned(db, automation_id, user)
            claimed_at = datetime.now(timezone.utc)
            if automation.cron_expression is None:
                claim = await db.execute(self._claim_one_time(automation, claimed_at))
                if claim.rowcount != 1:
                    raise AutomationException(
                        "Already running, or paused: enable it with a future time "
                        "first",
                        error_code=ErrorCode.VALIDATION_ERROR,
                        status_code=409,
                    )
            else:
                automation.last_run_at = claimed_at
            await db.commit()
        result = await self._fire(automation, user, automation.device_ids | device_ids)
        if automation.cron_expression is None:
            await self._delete_fired(automation, claimed_at)
        return result

    async def run_due_automations(self) -> dict[str, Any]:
        # Dispatch job entry point. Advances schedules before firing so a crash
        # mid-dispatch can't re-fire the same slot on the next poll.
        now = datetime.now(timezone.utc)
        to_fire: list[Automation] = []
        users: dict[UUID, User] = {}
        async with self.session_factory() as db:
            result = await db.execute(
                select(Automation).filter(
                    Automation.enabled.is_(True),
                    Automation.next_run_at <= now,
                )
            )
            due = list(result.scalars().all())
            for automation in due:
                next_run: datetime | None = None
                if automation.cron_expression is not None:
                    # A row whose schedule can no longer be computed (exhausted
                    # year-bounded cron, timezone dropped from tzdata) must not
                    # abort the batch: disable it and move on.
                    try:
                        next_run = self.compute_next_run(
                            automation.cron_expression, automation.timezone
                        )
                    except Exception:
                        logger.exception(
                            "Automation %s (%s) schedule is uncomputable; disabling",
                            automation.id,
                            automation.name,
                        )
                        # Guarded like the claim below: a concurrent repair (PATCH
                        # of a schedule field) recomputes next_run_at, so only the
                        # still-broken row is disabled — never a just-fixed one.
                        await db.execute(
                            update(Automation)
                            .where(
                                Automation.id == automation.id,
                                Automation.next_run_at == automation.next_run_at,
                            )
                            .values(enabled=False)
                            .execution_options(synchronize_session=False)
                        )
                        continue
                try:
                    if automation.user_id not in users:
                        users[automation.user_id] = await db.get_one(
                            User, automation.user_id
                        )
                except Exception:
                    # Likely transient; leave the row due and retry next tick.
                    logger.exception(
                        "Automation %s: could not load user %s; skipping tick",
                        automation.id,
                        automation.user_id,
                    )
                    continue
                if automation.cron_expression is None:
                    claim = await db.execute(self._claim_one_time(automation, now))
                else:
                    # Compare-and-swap claim: only the dispatcher that advances
                    # the row fires it, so a concurrent process can't double-fire
                    # a slot.
                    claim = await db.execute(
                        update(Automation)
                        .where(
                            Automation.id == automation.id,
                            Automation.next_run_at == automation.next_run_at,
                        )
                        .values(next_run_at=next_run, last_run_at=now)
                        .execution_options(synchronize_session=False)
                    )
                if claim.rowcount == 1:
                    to_fire.append(automation)
            await db.commit()

        for automation in to_fire:
            retired = next(
                (m for m in self._run_model_ids(automation) if m not in MODELS), None
            )
            if retired is not None:
                await self._disable_unrunnable(automation, f"model {retired} retired")
                continue
            try:
                await self._fire(
                    automation, users[automation.user_id], automation.device_ids
                )
                if automation.cron_expression is None:
                    await self._delete_fired(automation, now)
            except ServiceException as exc:
                if exc.error_code == ErrorCode.WORKSPACE_NOT_FOUND:
                    # Soft-deleted workspace: the run can never succeed again.
                    await self._disable_unrunnable(
                        automation, f"workspace {automation.workspace_id} deleted"
                    )
                logger.exception(
                    "Automation %s (%s) failed to start",
                    automation.id,
                    automation.name,
                )
            except Exception:
                logger.exception(
                    "Automation %s (%s) failed to start", automation.id, automation.name
                )
        return {}

    @staticmethod
    def _claim_one_time(automation: Automation, now: datetime) -> Update:
        # Disabling is the claim: a failed start leaves the row paused, not due.
        return (
            update(Automation)
            .where(
                Automation.id == automation.id,
                Automation.cron_expression.is_(None),
                Automation.next_run_at == automation.next_run_at,
                Automation.enabled.is_(True),
            )
            .values(enabled=False, last_run_at=now)
            .execution_options(synchronize_session=False)
        )

    async def _delete_fired(self, automation: Automation, claimed_at: datetime) -> None:
        async with self.session_factory() as db:
            await db.execute(
                delete(Automation).where(
                    Automation.id == automation.id,
                    # Keep a row edited while it was firing: made recurring,
                    # rescheduled (even to the same time) or re-enabled.
                    Automation.cron_expression.is_(None),
                    Automation.next_run_at == automation.next_run_at,
                    Automation.enabled.is_(False),
                    Automation.last_run_at == claimed_at,
                )
            )
            await db.commit()

    async def _disable_unrunnable(self, automation: Automation, reason: str) -> None:
        async with self.session_factory() as db:
            await db.execute(
                update(Automation)
                .where(
                    Automation.id == automation.id,
                    # Guard against a concurrent repair: only disable if the
                    # row still points at the workspace and models that failed.
                    Automation.workspace_id == automation.workspace_id,
                    Automation.model_id == automation.model_id,
                    Automation.channel_members == automation.channel_members,
                )
                .values(enabled=False)
            )
            await db.commit()
        logger.warning("Automation %s disabled: %s", automation.id, reason)

    async def _fire(
        self, automation: Automation, user: User, device_ids: frozenset[UUID]
    ) -> AutomationRunResponse:
        # Re-check the saved models before creating the chat or channel — a model
        # retired after creation would otherwise leave an orphan every slot.
        for model_id in self._run_model_ids(automation):
            self._validate_model(model_id)
        await AgentService(session_factory=self.session_factory).ensure_devices_active(
            user.id, device_ids
        )
        if automation.channel_members is not None:
            return await self._start_channel(
                automation, user, automation.channel_members, device_ids
            )
        chat = await self._chat_service.create_chat(
            user,
            ChatCreate(
                title=self._run_title(automation),
                model_id=automation.model_id,
                workspace_id=automation.workspace_id,
            ),
        )
        try:
            await self._chat_service.initiate_chat_completion(
                ChatRequest(
                    prompt=automation.prompt,
                    chat_id=chat.id,
                    model_id=automation.model_id,
                    permission_mode=cast(PermissionMode, automation.permission_mode),
                    thinking_mode=automation.thinking_mode,
                    worktree=automation.worktree,
                    selected_persona_name=automation.selected_persona_name,
                ),
                user,
                device_ids=device_ids,
            )
        except Exception:
            # Don't leave an empty orphan chat for a run that never started.
            try:
                await self._chat_service.delete_chat(chat.id, user)
            except Exception:
                logger.exception(
                    "Failed to clean up chat %s after initiation failure", chat.id
                )
            raise
        return AutomationRunResponse(chat_id=chat.id)

    @staticmethod
    def _run_title(automation: Automation) -> str:
        # Timestamp keeps recurring runs distinguishable in the sidebar; sliced
        # so a max-length name still fits the 255 cap of chat and channel names.
        stamp = datetime.now(ZoneInfo(automation.timezone)).strftime("%b %d, %H:%M")
        return f"{automation.name} · {stamp}"[:255]

    async def _start_channel(
        self,
        automation: Automation,
        user: User,
        members: list[dict[str, Any]],
        device_ids: frozenset[UUID],
    ) -> AutomationRunResponse:
        channel = await channel_service.create(
            user,
            ChannelCreate(
                workspace_id=automation.workspace_id,
                name=self._run_title(automation),
                worktree=automation.worktree,
                members=[ChannelMemberCreate.model_validate(m) for m in members],
            ),
        )
        try:
            await channel_engine.post(
                channel, automation.prompt, [], device_ids, report_to_parent=False
            )
        except Exception:
            try:
                await channel_service.delete(channel)
            except Exception:
                logger.exception(
                    "Failed to clean up channel %s after post failure", channel.id
                )
            raise
        return AutomationRunResponse(channel_id=channel.id)
