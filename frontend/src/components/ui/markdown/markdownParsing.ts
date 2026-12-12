import type { Element as HastElement, ElementContent, Root as HastRoot, RootContent } from 'hast';
import type { MessageAttachment } from '@/types/chat.types';
import {
  buildHighlightSegments,
  CHAT_TOKEN_PREFIX,
  MODEL_TOKEN_PREFIX,
  type HighlightSegment,
} from '@/utils/mentionParser';
import { MENTION_PILL_CLASSNAME } from '../shared/HighlightedText/HighlightedText';

export const MATH_PATTERN = /(^|[^\\])(\$\$[\s\S]*?\$\$|\\\(|\\\[)/;

// What a blank-line split can break: link/footnote definitions used by other blocks, and
// raw HTML blocks that run until their end tag.
export const CROSS_BLOCK_PATTERN = /\]:|<!|<\?|<(?:pre|script|style|textarea)[\s/>]/i;

// Safe to start a new block; indented/list/blockquote lines must stay attached.
const SAFE_BLOCK_START_RE = /^(?![ \t]|[-*+] |\d+[.)] |>)\S/;
export const MENTION_TRAILING_PUNCTUATION = '.,:;!?';
// Code and display-math fences: marker + info string separate — closer must match opener,
// not any fence. 4+ columns of indent is indented code, not a fence.
const FENCE_LINE_RE = /^ {0,3}(`{3,}|~{3,}|\${2,})([^\n]*)$/;
const WHITESPACE_RE = /\s/;
const FILE_PATH_PREFIX_RE = /[\s(["'`]/;
const FILE_PATH_TRAILING_PUNCTUATION = '.,;:!?';
const FILE_PATH_CLOSERS: Record<string, string> = { ')': '(', ']': '[', '}': '{' };
const FILE_PATH_LINE_SUFFIX_RE = /(?::(\d+)(?::\d+|-\d+)?|#L(\d+)(?:-L?\d+)?)$/;
const FILE_PATH_SHAPE_RE = /^\/(?:[^\s/<>"'`?#]+\/)*[^\s/<>"'`?#]+$/;
const FILE_EXTENSION_RE = /^[A-Za-z][A-Za-z0-9]{0,9}$/;
const JOINED_PATHS_RE = /[,;:]\//;

export const createImageAttachment = (url: string, alt?: string): MessageAttachment => {
  return {
    id: url,
    file_url: url,
    file_type: 'image',
    filename: url.split('/').pop() || alt || 'image.jpg',
    message_id: '',
    created_at: '',
  };
};

// Chunk at blank lines outside fences so streaming keeps completed blocks byte-identical
// (memo skips re-parse). Isolation breaks CROSS_BLOCK_PATTERN constructs.
export function splitMarkdownBlocks(md: string): string[] {
  const lines = md.split('\n');
  const blocks: string[] = [];
  let current: string[] = [];
  let openFence: string | null = null;
  let pendingBlanks = 0;

  for (const line of lines) {
    if (!openFence && line.trim() === '') {
      if (current.length > 0) pendingBlanks++;
      continue;
    }
    if (pendingBlanks > 0) {
      if (SAFE_BLOCK_START_RE.test(line)) {
        blocks.push(current.join('\n'));
        current = [];
      } else {
        // Blank lines inside a loose list / continuation must be preserved
        for (let i = 0; i < pendingBlanks; i++) current.push('');
      }
      pendingBlanks = 0;
    }
    current.push(line);
    const fence = FENCE_LINE_RE.exec(line);
    if (fence) {
      if (!openFence) {
        // A backtick or $ fence's info string can't contain its own marker.
        if (fence[1][0] === '~' || !fence[2].includes(fence[1][0])) openFence = fence[1];
      } else if (
        // Per CommonMark, a closing fence uses the same character, is at least
        // as long as the opener, and has no info string — so ``` examples
        // inside a ```` fence don't end the block early.
        fence[1][0] === openFence[0] &&
        fence[1].length >= openFence.length &&
        fence[2].trim() === ''
      ) {
        openFence = null;
      }
    }
  }
  if (current.length > 0) blocks.push(current.join('\n'));
  return blocks;
}

// Mirrors the backend's channel mention resolution: case-insensitive name,
// trailing punctuation stripped until a member matches.
function memberMentionSegments(token: string, handles: ReadonlySet<string>): HighlightSegment[] {
  if (!token.startsWith('@')) return [{ text: token, isToken: false }];
  let name = token.slice(1);
  while (
    name &&
    !handles.has(name.toLowerCase()) &&
    MENTION_TRAILING_PUNCTUATION.includes(name.slice(-1))
  ) {
    name = name.slice(0, -1);
  }
  if (!name || !handles.has(name.toLowerCase())) return [{ text: token, isToken: false }];
  const rest = token.slice(name.length + 1);
  return [{ text: `@${name}`, isToken: true }, ...(rest ? [{ text: rest, isToken: false }] : [])];
}

const isChipToken = (token: string) =>
  token.startsWith(`@${MODEL_TOKEN_PREFIX}`) || token.startsWith(`@${CHAT_TOKEN_PREFIX}`);

function buildMentionPillNodes(
  value: string,
  handles: ReadonlySet<string> | undefined,
  allowChips: boolean,
): ElementContent[] | null {
  // null → caller keeps the original node (no tokens)
  const isChip = (token: string) => allowChips && isChipToken(token);
  let segments = buildHighlightSegments(value);
  if (handles) {
    segments = segments.flatMap((segment) => {
      if (!segment.isToken) return [segment];
      const memberSegments = memberMentionSegments(segment.text, handles);
      return memberSegments.some((s) => s.isToken) || !isChip(segment.text)
        ? memberSegments
        : [segment];
    });
  }
  if (!segments.some((segment) => segment.isToken)) return null;
  return segments.map((segment) =>
    segment.isToken
      ? {
          type: 'element',
          tagName: 'span',
          properties: isChip(segment.text)
            ? {
                className: handles ? undefined : MENTION_PILL_CLASSNAME,
                dataMentionChip: segment.text,
              }
            : { className: MENTION_PILL_CLASSNAME },
          children: [{ type: 'text', value: segment.text }],
        }
      : { type: 'text', value: segment.text },
  );
}

function walkMentionPills(
  node: HastRoot | HastElement,
  handles: ReadonlySet<string> | undefined,
  inLink: boolean,
): void {
  const children = node.children;
  for (let i = 0; i < children.length; i++) {
    const child = children[i];
    if (child.type === 'text') {
      const replacement = buildMentionPillNodes(child.value, handles, !inLink);
      if (replacement) {
        children.splice(i, 1, ...replacement);
        i += replacement.length - 1;
      }
    } else if (child.type === 'element' && child.tagName !== 'code' && child.tagName !== 'pre') {
      walkMentionPills(child, handles, inLink || child.tagName === 'a');
    }
  }
}

// Wraps @file mention and /command tokens of user-authored messages in pill
// spans, matching the input box's token highlighting. Code spans/blocks are
// skipped so pasted snippets (e.g. Python decorators) aren't restyled. Given
// lowercased channel member handles, only `@member` mentions are wrapped: agent
// text is full of `@` that are not mentions.
export const rehypeMentionPills = (handles?: ReadonlySet<string>) => {
  return (tree: HastRoot) => {
    walkMentionPills(tree, handles, false);
  };
};

function fileLinkElement(text: string): HastElement | null {
  if (JOINED_PATHS_RE.test(text)) return null;
  const suffix = FILE_PATH_LINE_SUFFIX_RE.exec(text);
  const path = suffix ? text.slice(0, suffix.index) : text;
  if (!FILE_PATH_SHAPE_RE.test(path)) return null;
  const basename = path.slice(path.lastIndexOf('/') + 1);
  const dot = basename.lastIndexOf('.');
  if (dot < 1 || !FILE_EXTENSION_RE.test(basename.slice(dot + 1))) return null;
  const line = suffix ? (suffix[1] ?? suffix[2]) : undefined;
  return {
    type: 'element',
    tagName: 'a',
    properties: {
      href: `file://${path.split('/').map(encodeURIComponent).join('/')}${line ? `#L${line}` : ''}`,
    },
    children: [{ type: 'text', value: text }],
  };
}

function stripFilePathTrailing(candidate: string): string {
  const counts: Record<string, number> = {};
  for (const char of candidate) counts[char] = (counts[char] ?? 0) + 1;
  let end = candidate.length;
  while (end > 0) {
    const last = candidate[end - 1];
    const opener = FILE_PATH_CLOSERS[last];
    if (opener) {
      counts[last]--;
      if ((counts[opener] ?? 0) > counts[last]) break;
    } else if (!FILE_PATH_TRAILING_PUNCTUATION.includes(last) && last !== "'" && last !== '"') {
      break;
    }
    end--;
  }
  return candidate.slice(0, end);
}

function buildFilePathNodes(
  value: string,
  gluedBefore: boolean,
  gluedAfter: boolean,
): ElementContent[] | null {
  const nodes: ElementContent[] = [];
  let textStart = 0;
  let start = value.indexOf('/');
  while (start !== -1) {
    if (start > 0 ? !FILE_PATH_PREFIX_RE.test(value[start - 1]) : gluedBefore) {
      start = value.indexOf('/', start + 1);
      continue;
    }
    let end = start;
    while (end < value.length && !WHITESPACE_RE.test(value[end])) end++;
    const text = stripFilePathTrailing(value.slice(start, end));
    const link = end === value.length && gluedAfter ? null : fileLinkElement(text);
    if (link) {
      if (start > textStart) nodes.push({ type: 'text', value: value.slice(textStart, start) });
      nodes.push(link);
      textStart = start + text.length;
    }
    start = value.indexOf('/', end);
  }
  if (nodes.length === 0) return null;
  if (textStart < value.length) nodes.push({ type: 'text', value: value.slice(textStart) });
  return nodes;
}

function inlineCodeFileLink(code: HastElement): HastElement | null {
  const className = code.properties.className;
  if (Array.isArray(className) && className.includes('language-math')) return null;
  const [text] = code.children;
  if (code.children.length !== 1 || text.type !== 'text') return null;
  return fileLinkElement(text.value.trim());
}

// Markdown can split one written path across siblings (`__init__` turns bold).
function isGluedSibling(sibling: RootContent | undefined): boolean {
  return sibling?.type === 'element' && sibling.tagName !== 'br';
}

function linkFilePaths<T extends RootContent>(children: T[]): (T | ElementContent)[] | null {
  let result: (T | ElementContent)[] | null = null;
  for (let i = 0; i < children.length; i++) {
    const child: RootContent = children[i];
    let replacement: ElementContent[] | null = null;
    if (child.type === 'text') {
      if (child.value.includes('/')) {
        replacement = buildFilePathNodes(
          child.value,
          isGluedSibling(children[i - 1]),
          isGluedSibling(children[i + 1]),
        );
      }
    } else if (child.type === 'element' && child.tagName === 'code') {
      const link = inlineCodeFileLink(child);
      if (link) replacement = [link];
    } else if (child.type === 'element' && child.tagName !== 'pre' && child.tagName !== 'a') {
      const linked = linkFilePaths(child.children);
      if (linked) child.children = linked;
    }
    if (replacement && !result) result = children.slice(0, i);
    if (!result) continue;
    if (!replacement) result.push(children[i]);
    else for (const node of replacement) result.push(node);
  }
  return result;
}

export const rehypeFilePathLinks = () => {
  return (tree: HastRoot) => {
    const linked = linkFilePaths(tree.children);
    if (linked) tree.children = linked;
  };
};
