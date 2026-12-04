// @vitest-environment jsdom

import { describe, expect, it } from 'vitest';
import type { Model } from '@/types/chat.types';
import { resolveModelId } from './useModelQueries';

const model = (model_id: string, extra: Partial<Model>): Model => ({
  model_id,
  name: model_id,
  agent_kind: 'opencode',
  context_window: null,
  thinking_modes: [],
  ...extra,
});

describe('resolveModelId', () => {
  const models = [model('old', { legacy: true }), model('off', { enabled: false })];

  it('finds no default among legacy and disabled models', () => {
    expect(resolveModelId(models, '')).toBe('');
  });

  it('keeps a known id even when its provider is disabled', () => {
    expect(resolveModelId(models, 'off')).toBe('off');
  });
});
