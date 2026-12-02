# Agentrove agent guide

Facts and rules for changing this repo. Search with `.worktrees/`, `node_modules/` and `target/` excluded: `.worktrees/` holds stale copies of the whole repo.

## Layout

- `backend/`: FastAPI app (`app/api/endpoints`, `app/services`, `app/models`, `app/core`, `app/db`), Alembic `migrations/`, `tests/`, `entrypoint.sh`, `Dockerfile`.
- `backend/app/services/acp/`: ACP agent sessions (`adapters.py` has one adapter per agent CLI: Claude, Codex, Copilot, Grok, OpenCode, Antigravity).
- `mcp-server/`: the Agentrove MCP server (`server.py`) and its HTTP client for the backend (`client.py`). It sits beside `backend/`, not inside it; the API image copies it to `/app/mcp-server/` and tests add it to `sys.path` (`backend/tests/bootstrap.py`).
- `frontend/`: React + Vite + TypeScript app, also the Tauri desktop shell (`frontend/src-tauri`, Rust).
- `desktop/run_build.mjs`: builds the desktop backend sidecar (`frontend/backend-sidecar`) that Tauri bundles.
- `backend/app/catalog/opencode.py` is generated: change it only by editing `scripts/opencode_catalog_overrides.toml` (provider allow-list, display-name overrides, keep-list, legacy flags) and running `python3 scripts/sync_opencode_catalog.py [models.dev snapshot.json]` with ruff 0.15.0 on `PATH`. The daily bump workflow runs it too.
- `scripts/acp-providers.env`: the only place the eight ACP provider CLI versions are written. Both Dockerfiles `COPY` it beside `scripts/install-acp-provider.sh`, which sources it and runs each provider's upstream install into the paths the Dockerfile passes; `desktop/run_build.mjs` parses it, and `scripts/bump-acp-providers.sh` rewrites it; `backend/tests/test_acp_provider_pins.py` fails on a pin hardcoded in a consumer.
- `scripts/playwright.env`: the only place the Playwright version is written. `backend/Dockerfile` and `sandbox/docker/Dockerfile` `COPY` and source it, and `desktop/run_build.mjs` parses it; `backend/tests/test_acp_provider_pins.py` fails on a hardcoded one. It is kept out of `acp-providers.env` so the daily provider bumps don't rebuild the sandbox image's browser layers. Docker containers keep the `playwright-core` they were created with, so a bump must keep `worker.cjs` working with older versions.
- `sandbox/`: sandbox Docker image; `scripts/`: `install-hooks.sh` (sets `core.hooksPath=.githooks`; the pre-commit hook runs lint-staged in `frontend/` and `pre-commit` on staged backend files).

## Backend

- SQLite only (aiosqlite): WAL, `NullPool`, `busy_timeout` 30s (`backend/app/db/sqlite.py`, `backend/app/db/session.py`). No Postgres.
- One uvicorn worker (`backend/entrypoint.sh`). SQLite's busy wait polls and is not FIFO, so lock waits can reorder requests.
- Client timeouts are shorter than the busy timeout: paired-machine requests 15s (unpair 5s) in `frontend/src-tauri/src/machine.rs` and `frontend/src/services/machineVault.ts`; web token refresh 45s (`frontend/src/lib/api.ts`). A request the client abandoned can still be served later and out of order. Account for this in auth and DB-write changes.
- Code style: ruff line length 88, py312, mypy `disallow_untyped_defs` (`backend/pyproject.toml`). Use the Alembic setup in `backend/migrations/`; `backend/tests/test_migrations.py` covers it.
- Tests use `backend/tests/conftest.py` fixtures (temp-file SQLite via `bootstrap.py`, `fake_acp_agent.py` for ACP). The autouse `endpoint_cache` fixture patches `app.utils.cache._open_cache_store`, the single place to swap the cache in tests; patch a module's own `cache_connection` only to inject a failure into that module. Coverage gates: `app` 85%, `mcp-server/` 87%, reported separately.
- Docker workspaces run the workspace browser's `worker.cjs` inside the sandbox container. On every launch `LocalDockerProvider.write_tmp_file` writes it to `/tmp` (which also starts a stopped container), and `LocalDockerProvider.spawn_process` with `as_agent=False` runs it through `docker exec -i -u user` with no `-w` and no login shell. Chromium's sandbox is off there because Docker's default seccomp blocks it. The runtime is baked at `/opt/agentrove-browser` and is found only through the exec's `-e` variables. Containers are never recreated, so ones from older images report "Recreate the workspace".

## MCP server

- MCP tokens are agent tokens. `_enforce_agent_routes` in `backend/app/core/user_manager.py` returns 403 for any `(method, path)` not in `AGENT_ROUTES`.
- Every backend route that `mcp-server/client.py` calls must be added to `AGENT_ROUTES`. `test_agent_route_allowlist_is_exactly_what_the_mcp_client_calls` in `backend/tests/test_auth.py` asserts the two sets are equal. Passing endpoint-level dependencies (e.g. chat membership) does not make a route reachable from MCP.

## Frontend

- Path alias `@/` = `frontend/src/`. Vitest merges `vite.config.ts`; default environment is `node`, component tests opt in with `// @vitest-environment jsdom`. Setup is `frontend/src/test/setup.ts`; shared fixtures in `frontend/src/test/fixtures.ts`.
- jsdom has no `ResizeObserver`. A component that adds one breaks its existing tests: stub it per test file as `Input.test.tsx` and `QueueMessageCard.test.tsx` do (`vi.stubGlobal` in `beforeEach`, `vi.unstubAllGlobals()` in `afterEach`).
- No `@testing-library/user-event`; use `fireEvent`.
- Chat events (`chat_created`, `stream_started`, `title_updated`) are parsed and dispatched once, in `frontend/src/hooks/chatEventSync.ts`. `frontend/src/hooks/useChatEvents.ts` (local) and `frontend/src/hooks/useRemoteMachineSync.ts` (remote machines) each pass it a `ChatEventOrigin` holding only what differs per origin; a step both origins need belongs in `chatEventSync.ts`.
- `patchChatInCache` (`frontend/src/hooks/queries/useChatQueries.ts`) writes with `Query.setState` after `replaceEqualDeep`. `setQueryData` would clear pending invalidations; a bare `setState` would drop structural sharing. Keep both properties.
- Composer lifetime: `ChatPage` keys `AgentPane` by chat id and `ChannelPage` keys `ChannelView` by channel id, so a chat switch remounts the composer and late callbacks cannot write across chats.
- There is no insert-at-cursor helper; `useInputAttachments.ts` uses `document.execCommand('insertText')`.
- `''` object keys fail `npm run lint` (`no-restricted-syntax` in `frontend/eslint.config.js`): Rollup has dropped such a key from production chunks.

## Compatibility rules

- Released frontends can be older than the backend they talk to. They ignore channel-feed envelope kinds they do not know (`default` case of `applyToSlice` in `frontend/src/store/channelStore.ts`; frontends up to v0.1.69 wiped the open channel instead and are unsupported), so a new kind is safe when older frontends still work without it. Changing or removing an existing kind or payload field breaks them. Released frontends also ignore unknown chat-feed kinds, but only after the origin's claim (`applyChatEvent` in `frontend/src/hooks/chatEventSync.ts`); older remote-machine claims read `event.chat_id`, so a new chat-feed kind must be safe to claim that way.
- Older backends ignore unknown request fields, so new optional request fields are safe.
- `GET /instance` advertises the machine's features as `capabilities` (`CAPABILITIES` in `backend/app/api/endpoints/instance.py`); the frontend gates on them through `useMachineCapability` / `cachedMachineCapability` (`frontend/src/hooks/queries/useMachineQueries.ts`), and a response without `capabilities` is an older machine that keeps the feature's inference fallback. A new feature a paired machine may lack adds a capability name instead of a new inference.
- Grok CLI is pinned as `GROK_VERSION` in `scripts/acp-providers.env` and bumped to `x.ai/cli/stable` by `scripts/bump-acp-providers.sh`: its ACP behavior changes arrive through bump PRs. Its modes are UI labels mapped to the CLI's `default`/`plan`; always-approve is the `--always-approve` launch flag; auto-review is `_meta.autoMode` on session new/load; effort is the `reasoning_effort` config option (ignored on load). See `GrokAgentAdapter` in `backend/app/services/acp/adapters.py`.

## Checks CI runs

Backend (`.github/workflows/backend-checks.yml`, Python 3.12, runs when `backend/`, `mcp-server/`, `sandbox/`, `scripts/`, `desktop/requirements*`, `desktop/run_build.mjs`, `desktop/entry.py`, the shared fixtures `frontend/src/test/*.json` or the workflow change). From `backend/`:

- Lint tools only, no project deps: `pip install ruff==0.15.0 mypy types-redis deptry pip-audit`. A venv with project deps gives dozens of unrelated mypy errors; use a throwaway venv with just these.
- `ruff check . ../mcp-server ../desktop/entry.py`, `ruff format --check . ../mcp-server ../desktop/entry.py`, `mypy app/`, `mypy --config-file pyproject.toml ../mcp-server ../desktop/entry.py`, `deptry . --requirements-files requirements.txt`. `pip-audit -r requirements.lock` is non-blocking.
- Direct deps live in `backend/requirements-core.txt` (shared with the desktop sidecar); `backend/requirements.txt` includes it with `-r` (deptry follows the include) and adds the server-only packages. `desktop/requirements.lock` is compiled from the core list constrained by `backend/requirements.lock`; CI recompiles it with `uv==0.13.10` and fails on `git diff --exit-code desktop/requirements.lock`. Both compile commands, run from the repo root, are in the lock headers.
- Tests: `uv pip install -r backend/requirements.lock pytest pytest-asyncio pytest-cov pytest-xdist ruff==0.15.0`, then `playwright-core` and its Chromium (`cli.js install --with-deps chromium --no-shell`) at the `scripts/playwright.env` pin into a cached `~/agentrove-browser`, then, with `NODE_PATH` and `PLAYWRIGHT_BROWSERS_PATH` pointing there, `COVERAGE_CORE=sysmon pytest tests -n auto --cov=app --cov=../mcp-server --cov-report=`, then `coverage report --include='app/*' --fail-under=85` and `--include='*/mcp-server/*' --fail-under=87`. The job has a Redis service and sets `TEST_REDIS_URL=redis://localhost:6379/0`; the Redis leg of `tests/test_cache_contract.py` skips locally without it and fails in CI without it. Likewise `tests/test_browser_worker.py` skips when node can't load Playwright and fails instead when `CI` is set.

Docker Smoke (`.github/workflows/docker-smoke.yml`, runs when either Dockerfile, `scripts/acp-providers.env`, `scripts/playwright.env`, `scripts/bump-acp-providers.sh`, `scripts/install-acp-provider.sh`, `backend/app/services/browser/worker.cjs` or `.github/actions/docker-smoke/` change): builds `backend/Dockerfile` and `sandbox/docker/Dockerfile` for linux/amd64 without pushing, then runs `--version` of every bundled agent CLI in each image and drives `worker.cjs` through start, navigate and screenshot in each image (`.github/actions/docker-smoke/`, `smoke-browser.cjs`, which uses the image's `NODE_PATH` and `PLAYWRIGHT_BROWSERS_PATH` when set and `/opt/agentrove-browser` otherwise). The daily bump workflow runs the same action before opening its PR, because `pull_request` runs on its `github.token` PRs wait for manual approval; the PR job is skipped on `bot/bump-acp-providers`. On push to `main`, `.github/workflows/build-sandbox.yml` builds the sandbox image per architecture on native runners (`ubuntu-latest` for amd64, `ubuntu-24.04-arm` for arm64, no QEMU), runs the same `smoke-clis.sh` and `smoke-browser.cjs` in each, and pushes by digest; its `merge` job moves `latest` and the short-sha tag only after both legs pass.

Production Web Smoke (`.github/workflows/production-web-smoke.yml`, runs when `frontend/Dockerfile.production`, `frontend/nginx-production.conf`, `docker-compose-production.yml` or the workflow change): runs `docker compose -f docker-compose-production.yml config --quiet` with a dummy `SECRET_KEY`, builds `frontend/Dockerfile.production` (context `./frontend`) for linux/amd64 without pushing, then runs `nginx -T` in it with `API_HOST=api-pr-42` through the image entrypoint (which renders the template with envsubst) and fails unless every `set $api_upstream` line reads `api-pr-42` and no `${API_HOST}` is left.

Frontend (`.github/workflows/frontend-checks.yml`, Node 20, runs when `frontend/` changes). From `frontend/`, after `npm ci --legacy-peer-deps`:

- `npm run lint`, `npm run format:check` (`prettier --check .`), `npm run typecheck`, `npm test` (`vitest run`, all tests), `npm run build`.
- The build job also builds `--mode desktop` (`dist-desktop`) and `--mode mobile` with `VITE_PLATFORM=mobile` (`dist-mobile`), and greps the mobile bundle for the folded flag.
- The Bundle Smoke Test job runs `npm run test:smoke` (`frontend/e2e/`, Playwright, Chromium): it starts a throwaway backend seeded with a chat on a one-file git repo, builds and serves `dist-desktop` with `vite preview`, opens landing → chat → editor → diff view, and fails on any page, console or worker error or failed static request. Locally: Python with `backend/requirements.lock` installed on `PATH`, `npx playwright install chromium`, ports 18321/18322 free, then `npm run test:smoke` from `frontend/`.

Desktop (`.github/workflows/desktop-checks.yml`, macos-latest, runs when `frontend/src-tauri/`, `rust-toolchain.toml` or the workflow change): creates empty `frontend/dist` and `frontend/backend-sidecar` (tauri-build needs `frontendDist` and bundle resources at compile time; `beforeBuildCommand` is never run), then `cargo test --locked` in `frontend/src-tauri`. Its rust-cache key (`desktop-pr-check-…`) is separate from the release cache and saved only from `main`.

PR checks do not run while the PR conflicts with `main`.

## Desktop / release

- `.github/workflows/desktop-release.yml` runs on `v*` tags and `workflow_dispatch` on macOS; `validate_only=true` builds, signs and notarizes without publishing.
- The Desktop PR check compiles the Tauri Rust (`frontend/src-tauri`, toolchain in `rust-toolchain.toml`) in the dev profile and runs its tests. The validate-only run remains the proof for the release build, bundling, signing and notarization: `gh workflow run desktop-release.yml --ref <branch> -f validate_only=true`.
- `desktop/run_build.mjs` pins the bundled Python, Node and ripgrep versions, reads the claude-agent-acp, Claude Code and codex-acp pins from `scripts/acp-providers.env` and the Playwright pin from `scripts/playwright.env`, and supports macOS arm64/x64 only. Tauri bundles `frontend/backend-sidecar/` as a resource.
- Tauri's resource copy turns symlinks and hardlinks into full files. After changing what `run_build.mjs` installs, list the release tarball (`tar -tzv`) for duplicated large binaries.
- Cargo caches saved on a tag ref are unreadable by later tags; `.github/workflows/desktop-rust-cache.yml` warms the cache from `main` (on Rust toolchain/lock changes and a twice-weekly schedule).
