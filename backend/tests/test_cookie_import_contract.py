import json
from pathlib import Path
from typing import Any

import pytest
from pydantic import ValidationError

from app.api.endpoints.websocket import (
    INVALID_COOKIES_ERROR,
    MAX_BROWSER_MESSAGE_BYTES,
    TOO_LARGE_ERROR,
)
from app.models.schemas.browser import (
    LAST_COOKIE_EXPIRY,
    MAX_COOKIE_BYTES,
    MAX_COOKIE_DOMAIN_LENGTH,
    MAX_COOKIE_PATH_LENGTH,
    MAX_COOKIES,
    ImportCookie,
)

# The frontend's Vitest runs the same cases through parseCookieExport.
COOKIE_IMPORT: dict[str, Any] = json.loads(
    (
        Path(__file__).resolve().parents[2]
        / "frontend"
        / "src"
        / "test"
        / "cookieImport.json"
    ).read_text()
)
CASES: list[dict[str, Any]] = COOKIE_IMPORT["cases"]


def test_fixture_limits_match_backend() -> None:
    assert COOKIE_IMPORT["limits"] == {
        "maxCookies": MAX_COOKIES,
        "maxMessageBytes": MAX_BROWSER_MESSAGE_BYTES,
        "maxCookieBytes": MAX_COOKIE_BYTES,
        "maxDomainLength": MAX_COOKIE_DOMAIN_LENGTH,
        "maxPathLength": MAX_COOKIE_PATH_LENGTH,
        "lastCookieExpiry": LAST_COOKIE_EXPIRY,
    }


def test_fixture_nothing_applied_codes_match_backend() -> None:
    assert set(COOKIE_IMPORT["nothingAppliedCodes"]) == {
        TOO_LARGE_ERROR.code,
        INVALID_COOKIES_ERROR.code,
    }


@pytest.mark.parametrize("case", CASES, ids=[case["name"] for case in CASES])
def test_fixture_case_backend_verdict(case: dict[str, Any]) -> None:
    if case["backend"] == "accept":
        ImportCookie.model_validate(case["cookie"])
    else:
        with pytest.raises(ValidationError):
            ImportCookie.model_validate(case["cookie"])


@pytest.mark.parametrize(
    "case",
    [case for case in CASES if case["frontend"] == "emit"],
    ids=[case["name"] for case in CASES if case["frontend"] == "emit"],
)
def test_fixture_frontend_emission_is_backend_accepted(case: dict[str, Any]) -> None:
    ImportCookie.model_validate(case.get("emits", case["cookie"]))
