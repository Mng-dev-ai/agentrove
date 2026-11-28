from typing import Literal

from fastapi import APIRouter, Depends, Query

from app.core.deps import get_agent_service, get_github_service
from app.core.security import get_current_user
from app.models.db_models.user import User
from app.models.schemas.github import (
    CreatePullRequestRequest,
    CreatePullRequestResponse,
    GenerateCommitMessageRequest,
    GenerateCommitMessageResponse,
    GeneratePRDescriptionRequest,
    GeneratePRDescriptionResponse,
    GitHubCollaborator,
    GitHubPRListResponse,
    GitHubReposResponse,
)
from app.services.agent import AgentService
from app.services.github import GitHubService

router = APIRouter()


@router.get("/repositories", response_model=GitHubReposResponse)
async def list_repositories(
    q: str = Query(default="", max_length=256),
    page: int = Query(default=1, ge=1),
    per_page: int = Query(default=20, ge=1, le=100),
    _current_user: User = Depends(get_current_user),
    github: GitHubService = Depends(get_github_service),
) -> GitHubReposResponse:
    return await github.list_repositories(q, page, per_page)


@router.get("/pulls", response_model=GitHubPRListResponse)
async def list_pull_requests(
    owner: str = Query(..., min_length=1),
    repo: str = Query(..., min_length=1),
    head: str | None = Query(default=None, min_length=1),
    state: Literal["open", "closed", "all"] = Query(default="open"),
    _current_user: User = Depends(get_current_user),
    github: GitHubService = Depends(get_github_service),
) -> GitHubPRListResponse:
    return await github.list_pull_requests(owner, repo, head, state)


@router.post("/pulls", response_model=CreatePullRequestResponse)
async def create_pull_request(
    request: CreatePullRequestRequest,
    _current_user: User = Depends(get_current_user),
    github: GitHubService = Depends(get_github_service),
) -> CreatePullRequestResponse:
    return await github.create_pull_request(request)


@router.post(
    "/generate-pr-description",
    response_model=GeneratePRDescriptionResponse,
)
async def generate_pr_description(
    request: GeneratePRDescriptionRequest,
    current_user: User = Depends(get_current_user),
    ai_service: AgentService = Depends(get_agent_service),
) -> GeneratePRDescriptionResponse:
    description = await ai_service.generate_pr_description(
        request.title, request.diff, request.model_id, current_user
    )
    return GeneratePRDescriptionResponse(description=description)


@router.post(
    "/generate-commit-message",
    response_model=GenerateCommitMessageResponse,
)
async def generate_commit_message(
    request: GenerateCommitMessageRequest,
    current_user: User = Depends(get_current_user),
    ai_service: AgentService = Depends(get_agent_service),
) -> GenerateCommitMessageResponse:
    message = await ai_service.generate_commit_message(
        request.diff, request.model_id, current_user
    )
    return GenerateCommitMessageResponse(message=message)


@router.get("/collaborators")
async def list_collaborators(
    owner: str = Query(..., min_length=1),
    repo: str = Query(..., min_length=1),
    _current_user: User = Depends(get_current_user),
    github: GitHubService = Depends(get_github_service),
) -> list[GitHubCollaborator]:
    return await github.list_collaborators(owner, repo)
