import asyncio
import logging

from app.services.sandbox_providers.base import SandboxProvider
from app.services.sandbox_providers.types import SandboxProviderType

logger = logging.getLogger(__name__)


class SandboxProviderRegistry:
    def __init__(self) -> None:
        self._providers: dict[
            tuple[SandboxProviderType, str | None], SandboxProvider
        ] = {}

    def get(
        self, provider_type: SandboxProviderType | str, workspace_path: str | None
    ) -> SandboxProvider:
        provider_type = SandboxProviderType(provider_type)
        # Every Docker workspace shares one daemon client; other providers are
        # bound to their workspace path.
        key = (
            provider_type,
            None if provider_type == SandboxProviderType.DOCKER else workspace_path,
        )
        provider = self._providers.get(key)
        if provider is None:
            provider = SandboxProvider.create_provider(
                provider_type, workspace_path=workspace_path
            )
            self._providers[key] = provider
        return provider

    async def close_all(self) -> None:
        providers = list(self._providers.values())
        self._providers.clear()
        results = await asyncio.gather(
            *[provider.cleanup() for provider in providers], return_exceptions=True
        )
        for result in results:
            if isinstance(result, Exception):
                logger.warning("Failed to close sandbox provider: %s", result)


sandbox_provider_registry = SandboxProviderRegistry()
