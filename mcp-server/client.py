import asyncio
import mimetypes
import os
import stat
from collections.abc import AsyncIterator, Callable
from functools import partial
from pathlib import Path
from typing import Any, BinaryIO

import httpx

DEFAULT_API_URL = "http://localhost:8080/api/v1"
VIDEO_EXTENSIONS = frozenset({".mp4", ".m4v", ".mov", ".webm"})
VIDEO_READ_SIZE = 1024 * 1024


def is_video(path: str) -> bool:
    return os.path.splitext(path)[1].lower() in VIDEO_EXTENSIONS


class AgentroveError(Exception):
    pass


class ChatBusyError(AgentroveError):
    pass


class AgentroveClient:
    def __init__(self, base_url: str, access_token: str) -> None:
        self._base_url = base_url.rstrip("/")
        self._http = httpx.AsyncClient(base_url=self._base_url, timeout=60.0)
        self._access_token = access_token
        self._models_cache: list[dict[str, Any]] | None = None

    async def aclose(self) -> None:
        await self._http.aclose()

    async def _send(self, method: str, path: str, **kwargs: Any) -> httpx.Response:
        headers = {"Authorization": f"Bearer {self._access_token}"}
        headers.update(kwargs.pop("headers", {}))
        return await self._http.request(method, path, headers=headers, **kwargs)

    async def request(
        self,
        method: str,
        path: str,
        *,
        expected: tuple[int, ...] = (200,),
        **kwargs: Any,
    ) -> httpx.Response:
        try:
            resp = await self._send(method, path, **kwargs)
            if resp.status_code == 401:
                raise AgentroveError(
                    "AgentRove access token was rejected (expired or revoked) "
                    "— start a new session to get a fresh token."
                )
        except httpx.HTTPError as e:
            # Transport errors (e.g. ConnectTimeout) often str() to "" — name the
            # exception class and target URL so tool errors stay diagnosable.
            raise AgentroveError(
                f"Cannot reach the AgentRove API at {self._base_url}: "
                f"{type(e).__name__}: {e}"
            ) from e
        if resp.status_code not in expected:
            raise AgentroveError(f"{method} {path} -> {resp.status_code}: {resp.text}")
        return resp

    async def _request_object(
        self, method: str, path: str, **kwargs: Any
    ) -> dict[str, Any]:
        body: dict[str, Any] = (await self.request(method, path, **kwargs)).json()
        return body

    async def _request_list(
        self, method: str, path: str, **kwargs: Any
    ) -> list[dict[str, Any]]:
        body: list[dict[str, Any]] = (await self.request(method, path, **kwargs)).json()
        return body

    async def list_workspaces(self) -> list[dict[str, Any]]:
        resp = await self.request("GET", "/workspaces", params={"per_page": 100})
        workspaces: list[dict[str, Any]] = resp.json()["items"]
        return workspaces

    async def resolve_workspace_id(self, workspace_id: str | None) -> str:
        if workspace_id:
            return workspace_id
        resp = await self.request("GET", "/workspaces", params={"per_page": 1})
        items = resp.json()["items"]
        if not items:
            raise AgentroveError("No workspaces found — create one in AgentRove first.")
        first_id: str = items[0]["id"]
        return first_id

    async def list_chats(
        self, workspace_id: str | None, page: int, per_page: int, archived: bool
    ) -> dict[str, Any]:
        params: dict[str, Any] = {
            "page": page,
            "per_page": per_page,
            "archived": archived,
        }
        if workspace_id:
            params["workspace_id"] = workspace_id
        return await self._request_object("GET", "/chat/chats", params=params)

    async def search_chats(
        self, query: str, workspace_id: str | None, limit: int
    ) -> dict[str, Any]:
        params: dict[str, Any] = {"q": query, "limit": limit}
        if workspace_id:
            params["workspace_id"] = workspace_id
        return await self._request_object("GET", "/chat/chats/search", params=params)

    async def get_chat(self, chat_id: str) -> dict[str, Any]:
        return await self._request_object("GET", f"/chat/chats/{chat_id}")

    async def list_personas(self) -> list[dict[str, Any]]:
        resp = await self.request("GET", "/settings/")
        return resp.json().get("personas") or []

    async def get_persona(self, name: str) -> dict[str, Any]:
        personas = await self.list_personas()
        persona = next((p for p in personas if p["name"] == name), None)
        if persona is None:
            raise AgentroveError(f"No persona named {name!r} exists.")
        return persona

    async def create_persona(self, name: str, content: str) -> dict[str, Any]:
        persona = {"name": name, "content": content}
        await self._write_personas(partial(self._add_persona, persona))
        return persona

    async def update_persona(self, name: str, content: str) -> dict[str, Any]:
        persona = {"name": name, "content": content}
        await self._write_personas(partial(self._replace_persona, persona))
        return persona

    async def delete_persona(self, name: str) -> None:
        await self._write_personas(partial(self._remove_persona, name))

    async def _write_personas(
        self, change: Callable[[list[dict[str, Any]]], list[dict[str, Any]]]
    ) -> None:
        # No per-persona API — personas are a settings list; read-modify-PATCH.
        for _ in range(2):
            settings = (await self.request("GET", "/settings/")).json()
            body: dict[str, Any] = {"personas": change(settings.get("personas") or [])}
            if "settings_version" in settings:
                body["expected_version"] = settings["settings_version"]
            resp = await self.request(
                "PATCH", "/settings/", json=body, expected=(200, 409)
            )
            if resp.status_code == 200:
                return
        raise AgentroveError("Personas were changed concurrently; try again.")

    @staticmethod
    def _add_persona(
        persona: dict[str, Any], personas: list[dict[str, Any]]
    ) -> list[dict[str, Any]]:
        if any(p["name"] == persona["name"] for p in personas):
            raise AgentroveError(f"A persona named {persona['name']!r} already exists.")
        return [*personas, persona]

    @staticmethod
    def _replace_persona(
        persona: dict[str, Any], personas: list[dict[str, Any]]
    ) -> list[dict[str, Any]]:
        if not any(p["name"] == persona["name"] for p in personas):
            raise AgentroveError(f"No persona named {persona['name']!r} exists.")
        return [persona if p["name"] == persona["name"] else p for p in personas]

    @staticmethod
    def _remove_persona(
        name: str, personas: list[dict[str, Any]]
    ) -> list[dict[str, Any]]:
        remaining = [p for p in personas if p["name"] != name]
        if len(remaining) == len(personas):
            raise AgentroveError(f"No persona named {name!r} exists.")
        return remaining

    async def list_models(self, agent_kind: str | None) -> list[dict[str, Any]]:
        params = {"agent_kind": agent_kind} if agent_kind else None
        models = await self._request_list("GET", "/models/", params=params)
        return [m for m in models if m.get("enabled", True)]

    async def resolve_model(self, model_id: str | None) -> dict[str, Any]:
        if model_id is None:
            enabled = await self.list_models(None)
            if not enabled:
                raise AgentroveError(
                    "No enabled models: turn a provider on in Settings → Providers "
                    "or pass model_id."
                )
            current = [m for m in enabled if not m["legacy"]]
            return next(
                (m for m in current if m["agent_kind"] == "claude"),
                current[0] if current else enabled[0],
            )
        if self._models_cache is None:
            resp = await self.request("GET", "/models/")
            self._models_cache = resp.json()
        chosen = next(
            (m for m in self._models_cache if m["model_id"] == model_id), None
        )
        if chosen is None:
            raise AgentroveError(f"Unknown model_id: {model_id}")
        return chosen

    async def create_chat(
        self,
        title: str,
        workspace_id: str,
        model_id: str,
        parent_chat_id: str | None = None,
    ) -> dict[str, Any]:
        body: dict[str, Any] = {
            "title": title,
            "model_id": model_id,
            "workspace_id": workspace_id,
        }
        # Backend overrides workspace_id with the parent's for sub-threads.
        if parent_chat_id:
            body["parent_chat_id"] = parent_chat_id
        return await self._request_object(
            "POST", "/chat/chats", json=body, expected=(201,)
        )

    async def send_message(
        self,
        chat_id: str,
        prompt: str,
        model_id: str,
        permission_mode: str,
        thinking_mode: str | None = None,
        worktree: bool = False,
        base_branch: str | None = None,
        fast_mode: bool = False,
        persona: str | None = None,
        report_to_parent: bool = False,
    ) -> dict[str, Any]:
        data = self._turn_form(
            model_id,
            permission_mode,
            thinking_mode,
            worktree,
            base_branch,
            fast_mode,
            persona,
        )
        data.update(prompt=prompt, chat_id=chat_id, report_to_parent=report_to_parent)
        resp = await self.request("POST", "/chat/chat", data=data, expected=(200, 409))
        if resp.status_code == 409:
            raise ChatBusyError(resp.json()["detail"])
        body: dict[str, Any] = resp.json()
        return body

    async def queue_message(
        self,
        chat_id: str,
        prompt: str,
        model_id: str,
        permission_mode: str,
        send_now: bool,
        thinking_mode: str | None = None,
        worktree: bool = False,
        base_branch: str | None = None,
        fast_mode: bool = False,
        persona: str | None = None,
        report_to_parent: bool = False,
    ) -> dict[str, Any]:
        data = self._turn_form(
            model_id,
            permission_mode,
            thinking_mode,
            worktree,
            base_branch,
            fast_mode,
            persona,
        )
        data.update(
            content=prompt, send_now=send_now, report_to_parent=report_to_parent
        )
        return await self._request_object(
            "POST", f"/chat/chats/{chat_id}/queue", data=data, expected=(201,)
        )

    @staticmethod
    def _turn_form(
        model_id: str,
        permission_mode: str,
        thinking_mode: str | None,
        worktree: bool,
        base_branch: str | None,
        fast_mode: bool,
        persona: str | None,
    ) -> dict[str, Any]:
        # Form endpoints (no files); httpx bools "true"/"false" parse in FastAPI.
        data: dict[str, Any] = {
            "model_id": model_id,
            "permission_mode": permission_mode,
            "worktree": worktree,
            "fast_mode": fast_mode,
            # A no-op on a chat create_chat just made: nothing to inherit yet.
            "inherit_turn_settings": True,
        }
        if thinking_mode:
            data["thinking_mode"] = thinking_mode
        if base_branch:
            data["base_branch"] = base_branch
        if persona:
            data["selected_persona_name"] = persona
        return data

    async def attach_file(self, chat_id: str, path: str) -> dict[str, Any]:
        file_path = Path(path)
        if is_video(file_path.name):
            return await self._attach_video(chat_id, file_path)
        content_type = (
            mimetypes.guess_type(file_path.name)[0] or "application/octet-stream"
        )
        try:
            with file_path.open("rb") as file:
                resp = await self.request(
                    "POST",
                    f"/chat/chats/{chat_id}/attachments",
                    files={"file": (file_path.name, file, content_type)},
                    expected=(201,),
                )
        except OSError as exc:
            raise AgentroveError(f"Cannot read attachment {path!r}: {exc}") from exc
        body: dict[str, Any] = resp.json()
        return body

    async def _attach_video(self, chat_id: str, path: Path) -> dict[str, Any]:
        try:
            # Opening a FIFO without O_NONBLOCK waits for a writer.
            fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK)
            with open(fd, "rb", buffering=0) as file:
                info = os.fstat(fd)
                if not stat.S_ISREG(info.st_mode):
                    raise AgentroveError(
                        f"Cannot read attachment {str(path)!r}: not a regular file"
                    )
                resp = await self.request(
                    "POST",
                    f"/chat/chats/{chat_id}/attachments/video",
                    params={"filename": path.name, "size": info.st_size},
                    content=self._read_pieces(file, info.st_size),
                    expected=(201,),
                )
        except OSError as exc:
            raise AgentroveError(
                f"Cannot read attachment {str(path)!r}: {exc}"
            ) from exc
        body: dict[str, Any] = resp.json()
        return body

    @staticmethod
    async def _read_pieces(file: BinaryIO, size: int) -> AsyncIterator[bytes]:
        left = size
        while left and (
            piece := await asyncio.to_thread(file.read, min(left, VIDEO_READ_SIZE))
        ):
            yield piece
            left -= len(piece)

    async def browser(self, action: str, args: dict[str, Any]) -> dict[str, Any]:
        body = await self._request_object(
            "POST", "/chat/browser", json={"action": action, **args}
        )
        if "error" in body:
            raise AgentroveError(body["error"]["message"])
        result: dict[str, Any] = body["result"]
        return result

    async def stop_chat(self, chat_id: str) -> None:
        await self.request("DELETE", f"/chat/chats/{chat_id}/stream", expected=(204,))

    async def get_chat_status(self, chat_id: str) -> dict[str, Any]:
        return await self._request_object("GET", f"/chat/chats/{chat_id}/status")

    async def respond_to_permission(
        self, chat_id: str, request_id: str, option_id: str
    ) -> str | None:
        resp = await self.request(
            "POST",
            f"/chat/chats/{chat_id}/permissions/{request_id}/respond",
            data={"option_id": option_id},
            expected=(200, 404),
        )
        return resp.json()["detail"] if resp.status_code == 404 else None

    async def respond_to_elicitation(
        self, chat_id: str, request_id: str, action: str, content: dict[str, Any] | None
    ) -> str | None:
        resp = await self.request(
            "POST",
            f"/chat/chats/{chat_id}/elicitation/{request_id}/respond",
            json={"request_id": request_id, "action": action, "content": content},
            expected=(200, 404),
        )
        return resp.json()["detail"] if resp.status_code == 404 else None

    async def get_messages(
        self, chat_id: str, limit: int, cursor: str | None
    ) -> dict[str, Any]:
        params: dict[str, Any] = {"limit": limit, "omit_tool_results": "true"}
        if cursor:
            params["cursor"] = cursor
        return await self._request_object(
            "GET", f"/chat/chats/{chat_id}/messages", params=params
        )

    async def get_context_usage(self, chat_id: str) -> dict[str, Any] | None:
        try:
            resp = await self.request("GET", f"/chat/chats/{chat_id}/context-usage")
        except AgentroveError:
            # No usage yet (fresh chat) or transient failure — not worth failing
            # the read that asked for messages.
            return None
        body: dict[str, Any] = resp.json()
        return body

    async def list_channels(self, workspace_id: str | None) -> list[dict[str, Any]]:
        params = {"workspace_id": workspace_id} if workspace_id else None
        return await self._request_list("GET", "/channels", params=params)

    async def get_channel(self, channel_id: str) -> dict[str, Any]:
        return await self._request_object("GET", f"/channels/{channel_id}")

    async def get_channel_messages(
        self, channel_id: str, after_seq: int
    ) -> list[dict[str, Any]]:
        return await self._request_list(
            "GET", f"/channels/{channel_id}/messages", params={"after_seq": after_seq}
        )

    async def create_channel(self, body: dict[str, Any]) -> dict[str, Any]:
        return await self._request_object(
            "POST", "/channels", json=body, expected=(201,)
        )

    async def post_channel_message(
        self, channel_id: str, content: str, report_to_parent: bool
    ) -> dict[str, Any]:
        return await self._request_object(
            "POST",
            f"/channels/{channel_id}/messages",
            data={"content": content, "report_to_parent": report_to_parent},
            expected=(201,),
        )

    async def stop_channel(self, channel_id: str) -> None:
        await self.request("POST", f"/channels/{channel_id}/stop", expected=(204,))

    async def list_automations(self) -> list[dict[str, Any]]:
        return await self._request_list("GET", "/automations")

    async def create_automation(self, body: dict[str, Any]) -> dict[str, Any]:
        return await self._request_object(
            "POST", "/automations", json=body, expected=(201,)
        )

    async def update_automation(
        self, automation_id: str, body: dict[str, Any]
    ) -> dict[str, Any]:
        return await self._request_object(
            "PATCH", f"/automations/{automation_id}", json=body
        )

    async def notify_user(self, chat_id: str, title: str, body: str) -> dict[str, Any]:
        return await self._request_object(
            "POST",
            "/inbox/messages",
            json={"chat_id": chat_id, "title": title, "body": body},
            expected=(201,),
        )

    async def create_memory(self, body: dict[str, Any]) -> dict[str, Any]:
        return await self._request_object(
            "POST", "/memories", json=body, expected=(201,)
        )

    async def update_memory(
        self, memory_id: str, body: dict[str, Any]
    ) -> dict[str, Any]:
        return await self._request_object("PATCH", f"/memories/{memory_id}", json=body)

    async def search_memories(
        self, query: str, workspace_id: str | None
    ) -> list[dict[str, Any]]:
        params = {"query": query}
        if workspace_id:
            params["workspace_id"] = workspace_id
        return await self._request_list("GET", "/memories", params=params)

    async def read_memories(
        self, memory_ids: list[str], workspace_id: str | None
    ) -> list[dict[str, Any]]:
        if not memory_ids:
            return []
        params: dict[str, Any] = {"ids": memory_ids}
        if workspace_id:
            params["workspace_id"] = workspace_id
        return await self._request_list("GET", "/memories", params=params)

    async def delete_memory(self, memory_id: str) -> None:
        await self.request("DELETE", f"/memories/{memory_id}", expected=(204,))

    async def delete_automation(self, automation_id: str) -> None:
        await self.request("DELETE", f"/automations/{automation_id}", expected=(204,))

    async def run_automation(self, automation_id: str) -> dict[str, Any]:
        return await self._request_object("POST", f"/automations/{automation_id}/run")
