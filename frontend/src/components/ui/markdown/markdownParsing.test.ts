import { describe, it, expect } from 'vitest';
import type { Element as HastElement, Root as HastRoot } from 'hast';
import { rehypeFilePathLinks, rehypeMentionPills, splitMarkdownBlocks } from './markdownParsing';

const HANDLES: ReadonlySet<string> = new Set(['rev', 'reviewer', 'all', 'model']);
const PATHOLOGICAL_LENGTH = 50_000;
const PATHOLOGICAL_LINKS = 20_000;

function pillTexts(node: HastRoot | HastElement): string[] {
  return node.children.flatMap((child) => {
    if (child.type !== 'element') return [];
    if (child.properties.className !== 'mention-pill') return pillTexts(child);
    return [child.children.map((c) => (c.type === 'text' ? c.value : '')).join('')];
  });
}

function pills(children: HastElement['children']): string[] {
  const tree: HastRoot = {
    type: 'root',
    children: [{ type: 'element', tagName: 'p', properties: {}, children }],
  };
  rehypeMentionPills(HANDLES)(tree);
  return pillTexts(tree);
}

const text = (value: string) => [{ type: 'text' as const, value }];

describe('rehypeMentionPills with channel member handles', () => {
  it('leaves punctuation-only mentions alone', () => {
    expect(pills(text('see @. and @... or @: and @?!'))).toEqual([]);
  });

  it('strips trailing punctuation from a member handle', () => {
    expect(pills(text('thanks @rev, then @reviewer.'))).toEqual(['@rev', '@reviewer']);
  });

  it('matches the exact handle when one is a prefix of another', () => {
    expect(pills(text('@reviewer and @rev'))).toEqual(['@reviewer', '@rev']);
  });

  it('matches case-insensitively and keeps the original casing', () => {
    expect(pills(text('@ReViewer: @ALL!'))).toEqual(['@ReViewer', '@ALL']);
  });

  it('prefers a member named like a chip prefix', () => {
    expect(pills(text('@model: hi'))).toEqual(['@model']);
  });

  it('adds no chip marker to a chat mention inside a link', () => {
    const tree: HastRoot = {
      type: 'root',
      children: [
        {
          type: 'element',
          tagName: 'a',
          properties: {},
          children: text('@chat:768476ac-dc00-4df4-83c7-d06b9620aeee'),
        },
      ],
    };
    rehypeMentionPills(HANDLES)(tree);
    expect(JSON.stringify(tree)).not.toContain('dataMentionChip');
  });

  it('ignores non-members and code spans', () => {
    expect(
      pills([
        ...text('@stranger and '),
        {
          type: 'element',
          tagName: 'code',
          properties: {},
          children: text('@rev'),
        },
      ]),
    ).toEqual([]);
  });
});

describe('splitMarkdownBlocks fences', () => {
  it.each([
    ['a longer math fence', '$$$\nx\n\ny\n$$$'],
    ['a math fence with meta', '$$ tex\nx\n\ny\n$$'],
    ['a math fence with an over-indented closer', '$$\nx\n\n    $$\ny\n\nz\n$$'],
    ['a code fence with an over-indented closer', '```\na\n\n    ```\nb\n\nc\n```'],
    ['a code fence after an indented-code opener', '    ```\na\n```\nx\n\ny\n```'],
    ['a code fence after a tab-indented opener', '\t```\na\n```\nx\n\ny\n```'],
  ])('keeps %s in one block', (_, fenced) => {
    expect(splitMarkdownBlocks(`${fenced}\n\nafter`)).toEqual([fenced, 'after']);
  });

  it('splits at a blank line after a backtick line whose info string has a backtick', () => {
    expect(splitMarkdownBlocks('``` a`b\nx\n\ny')).toEqual(['``` a`b\nx', 'y']);
  });

  it('splits between ordinary math and code fences', () => {
    expect(splitMarkdownBlocks('$$\nx\n$$\n\ntext\n\n```js\na\n\nb\n```\n\nend')).toEqual([
      '$$\nx\n$$',
      'text',
      '```js\na\n\nb\n```',
      'end',
    ]);
  });
});

function fastestLinkingRun(links: number): number {
  let fastest = Infinity;
  for (let run = 0; run < 3; run++) {
    const children: HastElement['children'] = [];
    for (let i = 0; i < links; i++) {
      children.push(
        {
          type: 'element',
          tagName: 'strong',
          properties: {},
          children: [{ type: 'text', value: 'c' }],
        },
        { type: 'text', value: ' /r/a.ts ' },
      );
    }
    const tree: HastRoot = {
      type: 'root',
      children: [{ type: 'element', tagName: 'p', properties: {}, children }],
    };
    const started = performance.now();
    rehypeFilePathLinks()(tree);
    fastest = Math.min(fastest, performance.now() - started);
  }
  return fastest;
}

describe('rehypeFilePathLinks', () => {
  it.each(['/a.a', '/a/a'])('scans a 50k-character %j… line in linear time', (start) => {
    const value = start.padEnd(PATHOLOGICAL_LENGTH, start.slice(2));
    const tree: HastRoot = {
      type: 'root',
      children: [
        { type: 'element', tagName: 'p', properties: {}, children: [{ type: 'text', value }] },
      ],
    };
    const started = performance.now();
    rehypeFilePathLinks()(tree);
    expect(performance.now() - started).toBeLessThan(100);
  });

  it('links 20k paths in one paragraph in linear time', () => {
    const small = fastestLinkingRun(PATHOLOGICAL_LINKS / 10);
    const large = fastestLinkingRun(PATHOLOGICAL_LINKS);
    expect(large / small).toBeLessThan(30);
  });
});
