import type { ComponentType, SVGProps } from 'react';
import type { AgentKind } from '@/types/chat.types';
import { AntigravityIcon } from './AntigravityIcon';
import { ClaudeIcon } from './ClaudeIcon';
import { CodexIcon } from './CodexIcon';
import { CopilotIcon } from './CopilotIcon';
import { GrokIcon } from './GrokIcon';
import { OpencodeIcon } from './OpencodeIcon';

export const AGENT_ICONS: Record<AgentKind, ComponentType<SVGProps<SVGSVGElement>>> = {
  antigravity: AntigravityIcon,
  claude: ClaudeIcon,
  codex: CodexIcon,
  copilot: CopilotIcon,
  grok: GrokIcon,
  opencode: OpencodeIcon,
};
