import { lazy } from 'react';
import type { ToolComponent } from '@/types/ui.types';
import type { AgentKind } from '@/types/chat.types';
// inputOnly: the card never shows its tool's result.
// resultOnFailure: a failed call can hold a result beside its error, and the card shows both.
interface ToolCardMarks {
  inputOnly?: true;
  resultOnFailure?: true;
}
type ToolModuleLoader = (() => Promise<{ default: ToolComponent }>) & ToolCardMarks;
type ToolCardComponent = ToolComponent & ToolCardMarks;

const lazyToolComponents = new Map<string, ToolCardComponent>();

const toLazy = (loader: ToolModuleLoader): ToolCardComponent =>
  Object.assign(lazy(loader) as unknown as ToolComponent, {
    inputOnly: loader.inputOnly,
    resultOnFailure: loader.resultOnFailure,
  });

const inputOnly = (loader: ToolModuleLoader): ToolModuleLoader =>
  Object.assign(loader, { inputOnly: true as const });

const resultOnFailure = (loader: ToolModuleLoader): ToolModuleLoader =>
  Object.assign(loader, { resultOnFailure: true as const });

const codexShellLoader: ToolModuleLoader = () =>
  import('./codex/ShellTool').then((m) => ({ default: m.ShellTool }));

// Codex kinds that need shape-specific renderers beyond the shared lowercase
// table below: Guardian auto-approval reviews arrive as kind "think", and kind
// "other" covers both image generation and collab-agent tool calls.
const codexToolLoaders: Record<string, ToolModuleLoader> = {
  think: resultOnFailure(() =>
    import('./codex/GuardianReviewTool').then((m) => ({ default: m.GuardianReviewTool })),
  ),
  other: () => import('./codex/OtherTool').then((m) => ({ default: m.OtherTool })),
};

const copilotToolLoaders: Record<string, ToolModuleLoader> = {
  execute: () => import('./copilot/ExecuteTool').then((m) => ({ default: m.ExecuteTool })),
  read: () => import('./copilot/ReadTool').then((m) => ({ default: m.ReadTool })),
  edit: () => import('./copilot/EditTool').then((m) => ({ default: m.EditTool })),
  fetch: () => import('./copilot/FetchTool').then((m) => ({ default: m.FetchTool })),
  // Copilot uses `kind: "other"` for sub-agent invocations.
  other: () => import('./copilot/AgentTool').then((m) => ({ default: m.AgentTool })),
};

const antigravityToolLoaders: Record<string, ToolModuleLoader> = {
  execute: () => import('./antigravity/ExecuteTool').then((m) => ({ default: m.ExecuteTool })),
  read: () => import('./antigravity/ReadTool').then((m) => ({ default: m.ReadTool })),
  edit: () => import('./antigravity/EditTool').then((m) => ({ default: m.EditTool })),
  search: () => import('./antigravity/SearchTool').then((m) => ({ default: m.SearchTool })),
  fetch: () => import('./claude/MCPTool').then((m) => ({ default: m.MCPTool })),
  delete: () => import('./claude/MCPTool').then((m) => ({ default: m.MCPTool })),
  move: () => import('./claude/MCPTool').then((m) => ({ default: m.MCPTool })),
  think: () => import('./claude/MCPTool').then((m) => ({ default: m.MCPTool })),
  other: () => import('./claude/MCPTool').then((m) => ({ default: m.MCPTool })),
};

// Grok surfaces its raw tool names via _meta["x.ai/tool"].name (the backend
// extracts these as tool_name for grok sessions). Backend web searches carry
// no x.ai/tool meta, so they arrive under the ACP kind "search".
const grokToolLoaders: Record<string, ToolModuleLoader> = {
  run_terminal_command: () => import('./grok/BashTool').then((m) => ({ default: m.BashTool })),
  write: inputOnly(() => import('./grok/WriteTool').then((m) => ({ default: m.WriteTool }))),
  search_replace: inputOnly(() => import('./grok/EditTool').then((m) => ({ default: m.EditTool }))),
  read_file: () => import('./grok/ReadTool').then((m) => ({ default: m.ReadTool })),
  list_dir: () => import('./grok/ListDirTool').then((m) => ({ default: m.ListDirTool })),
  grep: () => import('./grok/GrepTool').then((m) => ({ default: m.GrepTool })),
  web_fetch: () => import('./grok/WebFetchTool').then((m) => ({ default: m.WebFetchTool })),
  search: inputOnly(() =>
    import('./grok/WebSearchTool').then((m) => ({ default: m.WebSearchTool })),
  ),
  todo_write: inputOnly(() =>
    import('./grok/TodoWriteTool').then((m) => ({ default: m.TodoWriteTool })),
  ),
};

// OpenCode uses its raw tool names rather than ACP kinds, since its kinds
// collapse distinct tools (edit/write/patch all share kind "edit"). v2 renamed
// bash → shell and task → subagent; the v1 names stay for persisted chats.
const opencodeToolLoaders: Record<string, ToolModuleLoader> = {
  shell: () => import('./opencode/BashTool').then((m) => ({ default: m.BashTool })),
  bash: () => import('./opencode/BashTool').then((m) => ({ default: m.BashTool })),
  read: () => import('./opencode/ReadTool').then((m) => ({ default: m.ReadTool })),
  write: inputOnly(() => import('./opencode/WriteTool').then((m) => ({ default: m.WriteTool }))),
  edit: inputOnly(() => import('./opencode/EditTool').then((m) => ({ default: m.EditTool }))),
  grep: () => import('./opencode/GrepTool').then((m) => ({ default: m.GrepTool })),
  glob: () => import('./opencode/GlobTool').then((m) => ({ default: m.GlobTool })),
  webfetch: () => import('./opencode/WebFetchTool').then((m) => ({ default: m.WebFetchTool })),
  subagent: () => import('./opencode/TaskTool').then((m) => ({ default: m.TaskTool })),
  task: () => import('./opencode/TaskTool').then((m) => ({ default: m.TaskTool })),
  todowrite: inputOnly(() =>
    import('./opencode/TodoWriteTool').then((m) => ({ default: m.TodoWriteTool })),
  ),
  skill: () => import('./opencode/SkillTool').then((m) => ({ default: m.SkillTool })),
  question: () => import('./opencode/QuestionTool').then((m) => ({ default: m.QuestionTool })),
};

const toolLoaders: Record<string, ToolModuleLoader> = {
  Agent: () => import('./claude/AgentTool').then((m) => ({ default: m.AgentTool })),
  WebSearch: () => import('./claude/WebSearch').then((m) => ({ default: m.WebSearch })),
  TodoWrite: inputOnly(() => import('./claude/TodoWrite').then((m) => ({ default: m.TodoWrite }))),
  Write: inputOnly(() =>
    import('./claude/FileOperationTool').then((m) => ({ default: m.WriteTool })),
  ),
  Read: () => import('./claude/FileOperationTool').then((m) => ({ default: m.ReadTool })),
  Edit: inputOnly(() =>
    import('./claude/FileOperationTool').then((m) => ({ default: m.EditTool })),
  ),
  Bash: () => import('./claude/BashTool').then((m) => ({ default: m.BashTool })),
  Glob: () => import('./claude/GlobTool').then((m) => ({ default: m.GlobTool })),
  Grep: () => import('./claude/GrepTool').then((m) => ({ default: m.GrepTool })),
  NotebookEdit: inputOnly(() =>
    import('./claude/NotebookEditTool').then((m) => ({ default: m.NotebookEditTool })),
  ),
  WebFetch: () => import('./claude/WebFetchTool').then((m) => ({ default: m.WebFetchTool })),
  LSP: () => import('./claude/LSPTool').then((m) => ({ default: m.LSPTool })),
  AgentOutput: () =>
    import('./claude/AgentOutputTool').then((m) => ({ default: m.AgentOutputTool })),
  BashOutput: () => import('./claude/AgentOutputTool').then((m) => ({ default: m.BashOutputTool })),
  KillShell: inputOnly(() =>
    import('./claude/KillShellTool').then((m) => ({ default: m.KillShellTool })),
  ),
  EnterPlanMode: inputOnly(() =>
    import('./claude/PlanModeTool').then((m) => ({ default: m.EnterPlanModeTool })),
  ),
  ExitPlanMode: inputOnly(() =>
    import('./claude/PlanModeTool').then((m) => ({ default: m.ExitPlanModeTool })),
  ),

  execute: codexShellLoader,
  search: () => import('./codex/SearchTool').then((m) => ({ default: m.SearchTool })),
  read: () => import('./codex/ReadTool').then((m) => ({ default: m.ReadTool })),
  edit: resultOnFailure(() => import('./codex/EditTool').then((m) => ({ default: m.EditTool }))),
  fetch: () => import('./codex/FetchTool').then((m) => ({ default: m.FetchTool })),
  delete: inputOnly(() =>
    import('./codex/FileActionTool').then((m) => ({ default: m.DeleteTool })),
  ),
  move: inputOnly(() => import('./codex/FileActionTool').then((m) => ({ default: m.MoveTool }))),
};

const mcpLoader: ToolModuleLoader = () =>
  import('./claude/MCPTool').then((m) => ({ default: m.MCPTool }));
const webSearchLoader: ToolModuleLoader = () =>
  import('./claude/WebSearch').then((m) => ({ default: m.WebSearch }));
const agentRoveLoader: ToolModuleLoader = () =>
  import('./agentrove/AgentRoveTool').then((m) => ({ default: m.AgentRoveTool }));
const renderUiLoader: ToolModuleLoader = inputOnly(() =>
  import('./agentrove/RenderUiTool').then((m) => ({ default: m.RenderUiTool })),
);

const getOrCreateLazy = (key: string, loader: ToolModuleLoader) => {
  const existing = lazyToolComponents.get(key);
  if (existing) return existing;
  const component = toLazy(loader);
  lazyToolComponents.set(key, component);
  return component;
};

export const getToolComponent = (toolName: string, agentKind?: AgentKind): ToolCardComponent => {
  if (toolName === 'mcp__agentrove__render_ui') {
    return getOrCreateLazy(toolName, renderUiLoader);
  }

  // Same ACP kind names across agents, different rawInput/rawOutput — prefer agent-specific loaders.
  if (agentKind === 'antigravity' && !toolName.startsWith('mcp__')) {
    const loader = antigravityToolLoaders[toolName] ?? mcpLoader;
    return getOrCreateLazy(`antigravity:${toolName}`, loader);
  }

  if (agentKind === 'codex' && codexToolLoaders[toolName]) {
    return getOrCreateLazy(`codex:${toolName}`, codexToolLoaders[toolName]);
  }

  if (agentKind === 'copilot' && copilotToolLoaders[toolName]) {
    return getOrCreateLazy(`copilot:${toolName}`, copilotToolLoaders[toolName]);
  }

  if (agentKind === 'grok' && grokToolLoaders[toolName]) {
    return getOrCreateLazy(`grok:${toolName}`, grokToolLoaders[toolName]);
  }

  if (agentKind === 'opencode' && opencodeToolLoaders[toolName]) {
    return getOrCreateLazy(`opencode:${toolName}`, opencodeToolLoaders[toolName]);
  }

  if (toolLoaders[toolName]) {
    return getOrCreateLazy(toolName, toolLoaders[toolName]);
  }

  if (
    toolName.startsWith('mcp__web-search-prime__') ||
    toolName.startsWith('mcp__web_search_prime__')
  ) {
    return getOrCreateLazy(toolName, webSearchLoader);
  }

  if (toolName.startsWith('mcp__agentrove__')) {
    // The prefix is a collision-proof cache key — any tool name equal to it routes here.
    return getOrCreateLazy('mcp__agentrove__', agentRoveLoader);
  }

  return getOrCreateLazy(toolName, mcpLoader);
};
