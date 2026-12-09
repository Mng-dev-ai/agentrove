import copy
import json
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from uuid import uuid4

import pytest

from app.models.db_models.enums import MessageRole
from app.models.schemas.chat import Message as MessageSchema
from app.services.message import MessageService

# The frontend's Vitest holds buildSegments to the same cases.
CASES = json.loads(
    (
        Path(__file__).resolve().parents[2]
        / "frontend"
        / "src"
        / "test"
        / "contentRenderCompaction.json"
    ).read_text()
)


@pytest.mark.parametrize("case", CASES, ids=[case["name"] for case in CASES])
def test_fixture_compaction_is_what_the_backend_builds(case: dict[str, Any]) -> None:
    item = MessageSchema(
        id=uuid4(),
        chat_id=uuid4(),
        created_at=datetime.now(timezone.utc),
        role=MessageRole.ASSISTANT,
        content_render={"events": copy.deepcopy(case["events"])},
    )

    slim = MessageService._omit_tool_results(item)

    assert slim.content_render["events"] == case["compacted"]
    assert slim.tool_results_omitted is case["tool_results_omitted"]
    assert item.content_render["events"] == case["events"]
    assert item.tool_results_omitted is False
