import asyncio
from collections import deque
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any

from app.models.schemas.browser import BrowserControlState, BrowserErrorBody

if TYPE_CHECKING:
    # registry imports this module.
    from app.services.browser.registry import BrowserSandbox

HUMAN_HAS_CONTROL_MESSAGE = (
    "The user has taken control of the workspace browser. Ask them to press "
    "Release, then retry."
)


class BrowserError(Exception):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message

    def body(self) -> BrowserErrorBody:
        return BrowserErrorBody(code=self.code, message=self.message)


def _new_future() -> asyncio.Future[dict[str, Any]]:
    return asyncio.get_running_loop().create_future()


@dataclass(eq=False)
class Mutation:
    op: dict[str, Any]
    # The title of the agent's chat; None for the user's own input.
    agent: str | None
    future: asyncio.Future[dict[str, Any]] = field(default_factory=_new_future)
    request_id: int | None = None
    taken_over: bool = False

    # A slow remote page must not build a backlog of wheels and moves.
    def absorb(self, newer: "Mutation") -> bool:
        if self.agent is not None:
            return False
        if self.op["op"] == newer.op["op"] == "viewport":
            self.op = newer.op
            return True
        if (
            self.is_wheel()
            and newer.is_wheel()
            and self.op["modifiers"] == newer.op["modifiers"]
        ):
            self.op = {
                **newer.op,
                "dx": self.op["dx"] + newer.op["dx"],
                "dy": self.op["dy"] + newer.op["dy"],
            }
            return True
        if self.is_mouse_move() and newer.is_mouse_move():
            self.op = newer.op
            return True
        return False

    # A wheel and a pointer move commute, so one may merge past the other.
    def lets_pass(self, newer: "Mutation") -> bool:
        return self.agent is None and (
            (self.is_wheel() and newer.is_mouse_move())
            or (self.is_mouse_move() and newer.is_wheel())
        )

    def is_wheel(self) -> bool:
        return self.op.get("kind") == "wheel"

    def is_mouse_move(self) -> bool:
        return self.op.get("kind") == "mouse" and self.op.get("action") == "move"


class BrowserControl:
    def __init__(
        self,
        executor: "BrowserSandbox",
        on_change: Callable[[], None],
    ) -> None:
        self.paused = False
        self._reset_holds_pause = False
        self.inflight: Mutation | None = None
        self._executor = executor
        self._on_change = on_change
        self._queue: deque[Mutation] = deque()
        self._wake = asyncio.Event()
        self._consumer: asyncio.Task[None] | None = None

    @property
    def state(self) -> BrowserControlState:
        if self.paused:
            return "user"
        return "agent" if self.agent is not None else "idle"

    @property
    def agent(self) -> str | None:
        if self.inflight is not None and self.inflight.agent is not None:
            return self.inflight.agent
        return next((m.agent for m in self._queue if m.agent is not None), None)

    @property
    def busy(self) -> bool:
        return self.inflight is not None or bool(self._queue)

    async def submit_agent(self, agent: str, op: dict[str, Any]) -> dict[str, Any]:
        if self.paused:
            raise self._human_has_control()
        mutation = Mutation(op, agent)
        self._enqueue(mutation)
        self._on_change()
        return await mutation.future

    async def submit_user(
        self, op: dict[str, Any], *, passive: bool = False
    ) -> Mutation:
        if not passive and self.state == "agent":
            await self._take_over()
        mutation = Mutation(op, None)
        for queued in reversed(self._queue):
            if queued.absorb(mutation):
                mutation.future.cancel()
                return mutation
            if not queued.lets_pass(mutation):
                break
        self._enqueue(mutation)
        return mutation

    async def take_control(self) -> None:
        await self._take_over()

    def release(self) -> None:
        self.paused = False
        self._on_change()

    async def reset(self, *, hold: bool) -> None:
        self.paused = True
        self._reset_holds_pause = True
        self._drop_queued(self._human_has_control(), agent_only=False)
        await self._cancel_inflight(agent_only=False)
        await self._executor.stop(hold=hold)
        if self._reset_holds_pause:
            self.paused = False
        self._on_change()

    async def stop(self) -> None:
        if self.paused:
            raise self._human_has_control()
        stopped = BrowserError("browser_unavailable", "The workspace browser stopped.")
        self._drop_queued(stopped, agent_only=False)
        await self._executor.stop(hold=True)

    def close(self) -> None:
        if self._consumer is not None:
            self._consumer.cancel()
        closed = BrowserError("browser_unavailable", "The workspace browser closed.")
        self._drop_queued(closed, agent_only=False)
        if self.inflight is not None and not self.inflight.future.done():
            self.inflight.future.set_exception(closed)

    async def _take_over(self) -> None:
        self._reset_holds_pause = False
        if self.paused:
            return
        self.paused = True
        self._drop_queued(self._human_has_control(), agent_only=True)
        self._on_change()
        await self._cancel_inflight(agent_only=True)

    @staticmethod
    def _human_has_control() -> BrowserError:
        return BrowserError("human_has_control", HUMAN_HAS_CONTROL_MESSAGE)

    def _drop_queued(self, error: BrowserError, *, agent_only: bool) -> None:
        kept: deque[Mutation] = deque()
        for mutation in self._queue:
            if mutation.agent is not None:
                if not mutation.future.done():
                    mutation.future.set_exception(error)
            elif agent_only:
                kept.append(mutation)
            else:
                mutation.future.cancel()
        self._queue = kept

    async def _cancel_inflight(self, *, agent_only: bool) -> None:
        mutation = self.inflight
        if mutation is None or (agent_only and mutation.agent is None):
            return
        mutation.taken_over = True
        await self._executor.cancel(mutation)

    def _enqueue(self, mutation: Mutation) -> None:
        self._queue.append(mutation)
        self._wake.set()
        if self._consumer is None:
            self._consumer = asyncio.create_task(self._consume())

    async def _consume(self) -> None:
        while True:
            if not self._queue:
                self._wake.clear()
                await self._wake.wait()
                continue
            mutation = self._queue.popleft()
            if mutation.future.done():
                continue
            self.inflight = mutation
            try:
                result = await self._executor.run(mutation)
            except BrowserError as error:
                if mutation.taken_over and mutation.agent is None:
                    mutation.future.cancel()
                elif mutation.taken_over and error.code == "cancelled":
                    error = self._human_has_control()
                if not mutation.future.done():
                    mutation.future.set_exception(error)
            else:
                if not mutation.future.done():
                    mutation.future.set_result(result)
            finally:
                self.inflight = None
            if mutation.agent is not None:
                self._on_change()
