import { Suspense, use } from 'react';
import { lazyNamed } from '@/utils/lazyNamed';
import type { Components } from 'react-markdown';
import type {
  AnchorHTMLAttributes,
  HTMLAttributes,
  ImgHTMLAttributes,
  KeyboardEvent,
  MouseEvent,
} from 'react';
import clsx from 'clsx';
import toast from 'react-hot-toast';
import { AttachmentViewer } from '../attachment-viewer/AttachmentViewer';
import { Link } from '../primitives/Link/Link';
import { FloatingTooltip } from '../FloatingTooltip/FloatingTooltip';
import { WebLink } from '../WebLink/WebLink';
import { isImageUrl } from '@/utils/fileTypes';
import { parseFileHref, resolveFileLinkTarget } from '@/utils/file';
import type { Workspace } from '@/types/workspace.types';
import { ChatContext } from '@/contexts/ChatContextDefinition';
import { useUIStore } from '@/store/uiStore';
import { createImageAttachment } from './markdownParsing';
import { CodeBlock } from './CodeBlock';
import { ChatLink, CHAT_LINK_RE } from './ChatLink';
import { FaviconLabel } from './FaviconLabel';
import { MentionChip } from './MentionChip';
import styles from './markdownComponents.module.scss';

const Mermaid = lazyNamed(() => import('../Mermaid/Mermaid'), 'Mermaid');

type CommonProps = {
  children?: React.ReactNode;
} & HTMLAttributes<HTMLElement>;

interface CodeProps extends CommonProps {
  inline?: boolean;
  className?: string;
}

type LinkProps = AnchorHTMLAttributes<HTMLAnchorElement>;

type ImageProps = ImgHTMLAttributes<HTMLImageElement>;

type FileLinkChat = {
  chatId: string | undefined;
  sandboxId: string | undefined;
  workspaces: Workspace[];
  workspacesLoaded: boolean;
} | null;

function openWorkspaceFile(href: string, chat: FileLinkChat, split: boolean) {
  if (!chat) return;
  const parsed = parseFileHref(href);
  if (!parsed) return;
  const target = resolveFileLinkTarget(parsed.path, chat);
  if (!target) {
    toast("Still loading this machine's workspaces");
    return;
  }
  useUIStore.getState().openFileInEditor(target, chat.chatId, parsed.line, split);
}

function handleFileLinkClick(
  event: MouseEvent<HTMLAnchorElement>,
  href: string,
  chat: FileLinkChat,
) {
  event.preventDefault();
  event.stopPropagation();
  openWorkspaceFile(href, chat, event.shiftKey);
}

function handleFileLinkKeyDown(
  event: KeyboardEvent<HTMLAnchorElement>,
  href: string,
  chat: FileLinkChat,
) {
  if (event.key !== 'Enter' && event.key !== ' ') return;
  event.preventDefault();
  openWorkspaceFile(href, chat, event.shiftKey);
}

function webLinkHost(href: string | undefined): string | null {
  if (!href || !/^https?:/i.test(href)) return null;
  try {
    return new URL(href).hostname;
  } catch {
    return null;
  }
}

// Module-level so every MarkdownBlock sees the same components identity forever
// — the memo on completed blocks never busts after CodeBlock took copy state.
export const MARKDOWN_COMPONENTS: Components = {
  table: ({ children, ...props }: CommonProps) => (
    <div className={styles['table-wrap']}>
      <table className={styles.table} {...props}>
        {children}
      </table>
    </div>
  ),
  tbody: ({ children, ...props }: CommonProps) => (
    <tbody className={styles.tbody} {...props}>
      {children}
    </tbody>
  ),
  th: ({ children, ...props }: CommonProps) => (
    <th className={styles.th} {...props}>
      {children}
    </th>
  ),
  td: ({ children, ...props }: CommonProps) => (
    <td className={styles.td} {...props}>
      {children}
    </td>
  ),

  h1: ({ children, ...props }: CommonProps) => (
    <h1 className={styles.h1} {...props}>
      {children}
    </h1>
  ),
  h2: ({ children, ...props }: CommonProps) => (
    <h2 className={styles.h2} {...props}>
      {children}
    </h2>
  ),
  h3: ({ children, ...props }: CommonProps) => (
    <h3 className={styles.h3} {...props}>
      {children}
    </h3>
  ),

  span: ({ node, ...props }) => {
    const token = node?.properties.dataMentionChip;
    return typeof token === 'string' ? (
      <MentionChip token={token} className={props.className} />
    ) : (
      <span {...props} />
    );
  },

  p: function MarkdownParagraph({ children, ...props }: CommonProps) {
    const chat = use(ChatContext);
    if (typeof children === 'string' && isImageUrl(children.trim())) {
      const url = children.trim();
      return (
        <div className={styles['image-paragraph']}>
          <AttachmentViewer attachments={[createImageAttachment(url)]} chatId={chat?.chatId} />
        </div>
      );
    }

    return (
      <p className={styles.p} {...props}>
        {children}
      </p>
    );
  },
  strong: ({ children, ...props }: CommonProps) => (
    <strong className={styles.strong} {...props}>
      {children}
    </strong>
  ),
  em: ({ children, ...props }: CommonProps) => (
    <em className={styles.em} {...props}>
      {children}
    </em>
  ),

  code: ({ inline, className, children, ...props }: CodeProps) => {
    const match = /language-(\w+)/.exec(className || '');
    const codeContent = String(children ?? '').replace(/\n$/, '');
    const hasNewlines = codeContent.includes('\n');
    const isInline = inline || (!match && !hasNewlines);

    if (isInline) {
      return (
        <code className={clsx(styles['code-inline'], className)} {...props}>
          {codeContent}
        </code>
      );
    }

    if (!match) {
      return (
        <div className={styles['plain-code-block']}>
          <pre className={styles['plain-pre']}>
            <code className={styles['code-content']} {...props}>
              {codeContent}
            </code>
          </pre>
        </div>
      );
    }

    const language = match[1];
    if (language === 'mermaid') {
      return (
        <Suspense
          fallback={
            <pre className={styles['plain-pre']}>
              <code className={styles['code-content']}>{codeContent}</code>
            </pre>
          }
        >
          <Mermaid content={codeContent} />
        </Suspense>
      );
    }

    return (
      <CodeBlock language={language} codeContent={codeContent} className={className} {...props} />
    );
  },

  ul: ({ children, ...props }: CommonProps) => (
    <ul className={styles.ul} {...props}>
      {children}
    </ul>
  ),
  ol: ({ children, ...props }: CommonProps) => (
    <ol className={styles.ol} {...props}>
      {children}
    </ol>
  ),
  li: ({ children, ...props }: CommonProps) => (
    <li className={styles.li} {...props}>
      {children}
    </li>
  ),
  blockquote: ({ children, ...props }: CommonProps) => (
    <blockquote className={styles.blockquote} {...props}>
      {children}
    </blockquote>
  ),

  a: function MarkdownAnchor({ children, href, ...props }: LinkProps) {
    // useChatContext throws outside ChatProvider (file preview, landing, etc.).
    const chat = use(ChatContext);

    if (href && /^file:/i.test(href)) {
      return (
        <FloatingTooltip content={chat ? 'Open in editor · ⇧-click to split' : ''} inline>
          <Link
            {...props}
            variant="unstyled"
            className={clsx(styles.link, styles['file-link'])}
            role="button"
            tabIndex={0}
            onClick={(event) => handleFileLinkClick(event, href, chat)}
            onAuxClick={(event) => handleFileLinkClick(event, href, chat)}
            onKeyDown={(event) => handleFileLinkKeyDown(event, href, chat)}
          >
            {children}
          </Link>
        </FloatingTooltip>
      );
    }

    if (href && CHAT_LINK_RE.test(href)) {
      return (
        <ChatLink {...props} href={href}>
          {children}
        </ChatLink>
      );
    }

    if (href && isImageUrl(href)) {
      return <AttachmentViewer attachments={[createImageAttachment(href)]} chatId={chat?.chatId} />;
    }

    const host = webLinkHost(href);
    if (href && host) {
      return (
        <WebLink {...props} href={href} className={clsx(styles.link, styles['web-link'])}>
          <FaviconLabel host={host}>{children}</FaviconLabel>
        </WebLink>
      );
    }

    return (
      <Link
        href={href}
        variant="unstyled"
        className={styles.link}
        target="_blank"
        rel="noopener noreferrer"
        {...props}
      >
        {children}
      </Link>
    );
  },

  img: function MarkdownImage({ src, alt, ...props }: ImageProps) {
    const chat = use(ChatContext);
    if (src) {
      return (
        <AttachmentViewer attachments={[createImageAttachment(src, alt)]} chatId={chat?.chatId} />
      );
    }

    return <img className={styles.img} alt={alt || ''} loading="lazy" {...props} />;
  },

  hr: (props: HTMLAttributes<HTMLHRElement>) => <hr className={styles.hr} {...props} />,

  pre: ({ children, ...props }: CommonProps) => (
    <pre className={styles.pre} {...props}>
      {children}
    </pre>
  ),
};
