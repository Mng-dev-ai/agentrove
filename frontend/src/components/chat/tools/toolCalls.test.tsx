// @vitest-environment jsdom

import { Suspense, type ComponentType } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AgentKind } from '@/types/chat.types';
import type { ToolAggregate } from '@/types/tools.types';
import type { getToolComponent as GetToolComponent } from './registry';
import toolCalls from '@/test/toolCalls.json';

const CARD_MODULES = import.meta.glob(['./*/*.tsx', '!./*/*.test.tsx']);
const RENDERER_ATTRIBUTE = 'data-tool-renderer';

type ToolCallRow = (typeof toolCalls)[number];

let getToolComponent: typeof GetToolComponent;

function tagCardExports(path: string, module: Record<string, unknown>) {
  const card = path.replace(/^\.\//, '').replace(/\.tsx$/, '');
  return Object.fromEntries(
    Object.entries(module).map(([name, value]) => {
      if (!/^[A-Z]/.test(name)) return [name, value];
      const Card = value as ComponentType<Record<string, unknown>>;
      const Tagged = (props: Record<string, unknown>) => (
        <span {...{ [RENDERER_ATTRIBUTE]: `${card}#${name}` }} style={{ display: 'contents' }}>
          <Card {...props} />
        </span>
      );
      return [name, Tagged];
    }),
  );
}

function toolFromExpected(row: ToolCallRow): ToolAggregate {
  return {
    id: row.id,
    status: 'completed',
    children: [],
    ...(row.expected as Omit<ToolAggregate, 'id' | 'status' | 'children'>),
  };
}

beforeAll(async () => {
  for (const path of Object.keys(CARD_MODULES)) {
    vi.doMock(path, async (importOriginal) =>
      tagCardExports(path, await importOriginal<Record<string, unknown>>()),
    );
  }
  ({ getToolComponent } = await import('./registry'));
  await Promise.all(Object.values(CARD_MODULES).map((load) => load()));
}, 30_000);

afterEach(cleanup);

describe('tool cards render recorded ACP tool calls', () => {
  it.each(toolCalls.map((row) => [row.id, row] as const))('%s', async (_id, row) => {
    const Card = getToolComponent(row.expected.name, row.agent_kind as AgentKind);
    const { container } = render(
      <MemoryRouter>
        <Suspense fallback={null}>
          <Card tool={toolFromExpected(row)} />
        </Suspense>
      </MemoryRouter>,
    );

    const card = await waitFor(() => {
      const tagged = container.querySelector(`[${RENDERER_ATTRIBUTE}]`);
      expect(tagged).not.toBeNull();
      return tagged as Element;
    });
    for (const toggle of container.querySelectorAll('[aria-expanded="false"]')) {
      fireEvent.click(toggle);
    }

    expect(card.getAttribute(RENDERER_ATTRIBUTE)).toBe(row.renderer);
    for (const text of row.visible) expect(container.textContent).toContain(text);
    for (const text of row.absent) expect(container.textContent).not.toContain(text);
  });
});

describe('tool cards without their result', () => {
  const renderCard = async (tool: ToolAggregate, agentKind: AgentKind) => {
    const Card = getToolComponent(tool.name, agentKind);
    const { container } = render(
      <MemoryRouter>
        <Suspense fallback={null}>
          <Card tool={tool} />
        </Suspense>
      </MemoryRouter>,
    );
    await waitFor(() => expect(container.querySelector('.tool-card')).not.toBeNull());
    for (const toggle of container.querySelectorAll('[aria-expanded="false"]')) {
      fireEvent.click(toggle);
    }
    return container.textContent;
  };

  it('titles a Codex edit without an empty file name', async () => {
    const row = toolCalls.find(({ id }) => id === 'codex-edit')!;
    const text = await renderCard({ ...toolFromExpected(row), result: undefined }, 'codex');
    expect(text).toBe('Edited files');
  });

  it('claims no running review on a finished Codex Guardian review', async () => {
    const review: ToolAggregate = {
      id: 'g1',
      name: 'think',
      title: 'Guardian Review',
      status: 'completed',
      input: { review: { status: 'inProgress' }, action: { type: 'command', command: 'ls' } },
      children: [],
    };
    expect(await renderCard(review, 'codex')).toBe('Guardian reviewActionls');
  });

  it('claims no answer on an OpenCode question', async () => {
    const question: ToolAggregate = {
      id: 'q1',
      name: 'question',
      title: 'question',
      status: 'completed',
      input: { questions: [{ question: 'Which database?' }] },
      children: [],
    };
    expect(await renderCard(question, 'opencode')).toBe('Answered 1 questionWhich database?');
  });
});
