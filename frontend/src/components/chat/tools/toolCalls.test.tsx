// @vitest-environment jsdom

import { Suspense, type ComponentType } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { AgentKind } from '@/types/chat.types';
import type { ToolAggregate } from '@/types/tools.types';
import type { getToolComponent as GetToolComponent } from './registry';
import toolCalls from '@/test/toolCalls.json';

const CARD_MODULES = Object.keys(import.meta.glob('./*/*.tsx'));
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
  for (const path of CARD_MODULES) {
    vi.doMock(path, async (importOriginal) =>
      tagCardExports(path, await importOriginal<Record<string, unknown>>()),
    );
  }
  ({ getToolComponent } = await import('./registry'));
});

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
