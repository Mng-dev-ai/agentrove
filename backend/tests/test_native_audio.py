import base64
from pathlib import Path
from unittest.mock import AsyncMock, Mock

import pytest

from app.models.types import AgentKind
from app.services.acp.session import AcpSession, settings
from app.services.storage import StorageService


@pytest.mark.parametrize(
    ("kind", "model", "supported", "native"),
    [
        (AgentKind.CODEX, "gpt-6.3-astra", True, True),
        (AgentKind.CODEX, "gpt-6.3-astra", False, False),
        (AgentKind.CODEX, "future-model", True, True),
        (AgentKind.ANTIGRAVITY, "gemini-4-hydrogen", True, True),
        (AgentKind.CLAUDE, "opus", True, False),
    ],
)
async def test_audio_prompt_and_steer(
    kind: AgentKind,
    model: str,
    supported: bool,
    native: bool,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(settings, "STORAGE_PATH", str(tmp_path))
    assert StorageService.storage_target("audio/mpeg") == ("audio", "audio")
    data = b"ID3-test"
    (tmp_path / "voice.mp3").write_bytes(data)
    conn = AsyncMock()
    conn.ext_method.return_value = {"outcome": "injected"}
    session = AcpSession(Mock(), conn, Mock(), "test", "/work", kind)
    session.current_model = model
    session.supports_audio = supported
    attachments = [dict(file_type="audio", file_path="voice.mp3")]
    await session.send_prompt("listen", attachments)
    await session.steer_prompt("listen", attachments)
    prompt = conn.prompt.await_args.kwargs["prompt"]
    steer = conn.ext_method.await_args.args[1]["prompt"]
    assert [b.model_dump(by_alias=True, exclude_none=True) for b in prompt] == steer
    assert len(steer) == 2
    if native:
        assert "/work/voice.mp3" in steer[1]["_meta"]["agentrove.dev/audioFallback"]
        assert steer[1] == dict(
            _meta=steer[1]["_meta"],
            type="audio",
            mimeType="audio/mpeg",
            data=base64.b64encode(data).decode(),
        )
    else:
        assert "/work/voice.mp3" in steer[1]["text"]
