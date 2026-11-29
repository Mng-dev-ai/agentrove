import asyncio
from collections import deque
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Any, Literal, Protocol

SETTLE_TIMEOUT_SECONDS = 5.0
HUMAN_HAS_CONTROL_MESSAGE = (
    "The user has taken control of the workspace browser. Ask them to press "
    "Release, then retry."
)

BrowserControlState = Literal["idle", "agent", "user"]


class BrowserError(Exception):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message

    def body(self) -> dict[str, str]:
        return {"code": self.code, "message": self.message}


@dataclass(frozen=True)
class AgentRef:
    chat_id: str
    title: str


def _new_future() -> asyncio.Future[dict[str, Any]]:
    return asyncio.get_running_loop().create_future()


@dataclass(eq=False)
class Mutation:
    op: dict[str, Any]
    agent: AgentRef | None
    future: asyncio.Future[dict[str, Any]] = field(default_factory=_new_future)
    settled: asyncio.Event = field(default_factory=asyncio.Event)
    request_id: int | None = None
    taken_over: bool = False

    def collapses_into(self, newer: "Mutation") -> bool:
        if self.agent is not None or newer.agent is not None:
            return False
        if self.op["op"] == newer.op["op"] == "viewport":
            return True
        return self.is_mouse_move() and newer.is_mouse_move()

    def is_mouse_move(self) -> bool:
        return self.op.get("kind") == "mouse" and self.op.get("action") == "move"


class BrowserExecutor(Protocol):
    async def run(self, mutation: Mutation) -> dict[str, Any]: ...

    async def cancel(self, mutation: Mutation) -> None: ...

    async def stop(self) -> None: ...


class BrowserControl:
    def __init__(
        self,
        executor: BrowserExecutor,
        on_change: Callable[[], None],
        on_takeover: Callable[[], None],
    ) -> None:
        self.paused = False
        self.inflight: Mutation | None = None
        self._executor = executor
        self._on_change = on_change
        self._on_takeover = on_takeover
        self._queue: deque[Mutation] = deque()
        self._wake = asyncio.Event()
        self._consumer: asyncio.Task[None] | None = None

    @property
    def state(self) -> BrowserControlState:
        if self.paused:
            return "user"
        return "agent" if self.agent is not None else "idle"

    @property
    def agent(self) -> AgentRef | None:
        if self.inflight is not None and self.inflight.agent is not None:
            return self.inflight.agent
        return next((m.agent for m in self._queue if m.agent is not None), None)

    @property
    def busy(self) -> bool:
        return self.inflight is not None or bool(self._queue)

    async def submit_agent(self, agent: AgentRef, op: dict[str, Any]) -> dict[str, Any]:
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
        if self._queue and self._queue[-1].collapses_into(mutation):
            self._queue.pop().future.cancel()
        self._enqueue(mutation)
        return mutation

    async def take_control(self) -> None:
        await self._take_over()

    def release(self) -> None:
        self.paused = False
        self._on_change()

    async def reset(self) -> None:
        self.paused = True
        self._drop_queued(self._human_has_control(), agent_only=False)
        await self._cancel_inflight(agent_only=False)
        await self._executor.stop()
        self.paused = False
        self._on_change()

    def close(self) -> None:
        if self._consumer is not None:
            self._consumer.cancel()
        closed = BrowserError("browser_unavailable", "The workspace browser closed.")
        self._drop_queued(closed, agent_only=False)
        if self.inflight is not None and not self.inflight.future.done():
            self.inflight.future.set_exception(closed)

    async def _take_over(self) -> None:
        self.paused = True
        self._drop_queued(self._human_has_control(), agent_only=True)
        await self._cancel_inflight(agent_only=True)
        self._on_takeover()
        self._on_change()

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
        try:
            await asyncio.wait_for(mutation.settled.wait(), SETTLE_TIMEOUT_SECONDS)
        except TimeoutError:
            pass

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
                if mutation.taken_over and error.code == "cancelled":
                    error = self._human_has_control()
                if not mutation.future.done():
                    mutation.future.set_exception(error)
            else:
                if not mutation.future.done():
                    mutation.future.set_result(result)
            finally:
                self.inflight = None
                mutation.settled.set()
            if mutation.agent is not None:
                self._on_change()
