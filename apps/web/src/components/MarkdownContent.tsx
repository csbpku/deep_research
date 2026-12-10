import React, { useContext, useState } from 'react';
import type { Components } from 'react-markdown';
import type { SxProps, Theme } from '@mui/material/styles';
import dynamic from 'next/dynamic';
import { ZoomIn } from 'lucide-react';
import MermaidDiagram, { isMermaidSource } from './MermaidDiagram';

import { prepareContent } from '@/lib/markdown-content';
import { compactResearchCitations, type ResearchCitationSource } from '@/lib/research-citations';
import { MarkdownLinkContext, MarkdownRenderer, safeMarkdownUrl } from './MarkdownRenderer';

export { prepareContent } from '@/lib/markdown-content';

const SAFE_URL_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);
const SAFE_DATA_SVG = /^data:image\/svg\+xml(?:;charset=[a-z0-9._-]+)?;base64,[a-z0-9+/%._-]+={0,2}(?:#[a-z0-9_.-]+)?$/iu;

const MarkdownMathStyles = dynamic(() => import('./MarkdownMathStyles'));

export type MarkdownLinkClickHandler = (
  href: string,
  event: React.MouseEvent<HTMLAnchorElement>,
) => void;

const MarkdownInsideLinkContext = React.createContext<boolean>(false);

function ReferenceLink({
  href,
  children,
  className,
  label = '参考文献',
  ...props
}: React.ComponentPropsWithoutRef<'a'> & {
  label?: string;
}) {
  const [preview, setPreview] = useState<string | null>(null);
  const isReference = Boolean(href?.startsWith('#bib') || href?.startsWith('#user-content-fn-'));
  const external = href?.startsWith('https://') || href?.startsWith('http://');

  if (!isReference) {
    return (
      <a
        {...props}
        href={href}
        target={external ? '_blank' : undefined}
        rel={external ? 'noreferrer noopener' : undefined}
        className={classNames(className, 'reading-workbench-link')}
      >
        {children}
      </a>
    );
  }

  const showPreview = () => {
    const targetId = href?.slice(1);
    const target = targetId ? document.getElementById(targetId) : null;
    setPreview(target?.textContent?.replace(/\s+/gu, ' ').trim().slice(0, 360) || '正文中暂未找到对应参考文献。');
  };

  return (
    <span className="reading-workbench-reference" onMouseEnter={showPreview} onMouseLeave={() => setPreview(null)}>
      <a
        {...props}
        href={href}
        className={classNames(className, 'reading-workbench-link')}
        aria-label={`${label} ${reactNodeText(children)}`.trim()}
        onFocus={showPreview}
        onBlur={() => setPreview(null)}
      >
        {children}
      </a>
      {preview ? (
        <span
          className="reading-workbench-reference-tooltip"
          role="tooltip"
        >
          <span className="reading-workbench-reference-label">
            {label}
          </span>
          {preview}
        </span>
      ) : null}
    </span>
  );
}

function classNames(...values: Array<string | undefined>): string {
  return values.filter(Boolean).join(' ');
}

function isSafeImageSource(value: string): boolean {
  const isMissingArxivImage = /^https:\/\/(?:arxiv\.org|ar5iv\.labs\.arxiv\.org)\/html\/\d{4}\.\d{4,6}(?:v\d+)?$/iu.test(value);
  return !isMissingArxivImage && (
    /^https?:\/\//iu.test(value)
    || /^data:image\/svg\+xml;base64,[a-z0-9+/%._-]+={0,2}(?:#[a-z0-9_.-]+)?$/iu.test(value)
  );
}

function transformMarkdownUrl(value: string, key: string): string {
  if (key === 'src' && isSafeImageSource(value)) return value;
  return safeMarkdownUrl(value);
}

function transformRendererUrl(value: string, key: string): string {
  void key;
  if (SAFE_DATA_SVG.test(value)) return value;
  return safeMarkdownUrl(value);
}

/**
 * Source extraction frequently returns hard-wrapped plain text rather than
 * authored Markdown (especially PDF/arXiv). ReactMarkdown cannot infer
 * paragraphs from those wraps, so reflow that narrow case into readable
 * paragraphs while leaving real Markdown untouched.
 */

/**
 * MarkdownContent —— 已发布正文的渲染器（调研库详情、雷达详情等）。
 *
 * 排版直接消费共享 design-system token；不维护独立的文章调色板或 Tailwind prose 层。
 * 排版规则由 sx 按语义元素统一定义；这里额外处理少数交互与结构需求：
 *   - a：强制新窗口打开 + noreferrer（安全要求，不只是样式）
 *   - pre / code：代码块要更紧凑、可折行
 *   - table：需要外层横向滚动容器
 *
 * ⚠️ 与 MarkdownPreview.tsx 是两套东西：那个是 ImportDialog 专用的手写解析器
 * （支持文本选区回调），不走 react-markdown，也不共用这里的样式。
 */
function containsImageNode(node: unknown): boolean {
  if (!node || typeof node !== 'object') return false;
  const candidate = node as { tagName?: string; children?: unknown[] };
  if (candidate.tagName === 'img') return true;
  return candidate.children?.some(containsImageNode) ?? false;
}

function reactNodeText(node: React.ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(reactNodeText).join('');
  if (React.isValidElement<{ children?: React.ReactNode }>(node)) return reactNodeText(node.props.children);
  return '';
}

const components: Components = {
  // Imported article bodies often contain meaningful single line breaks even
  // when they are not fully-authored Markdown. Preserve those breaks instead
  // of letting the browser collapse the whole body into one dense paragraph.
  // Image-only Markdown is represented as a paragraph containing an image.
  // Our image renderer returns a figure, which cannot legally live inside p.
  p: ({ children, node }) => (
    containsImageNode(node)
      ? <div className="reading-workbench-image-block">{children}</div>
      : <p>{children}</p>
  ),
  hr: () => <hr />,
  img: ({ src, alt, title }) => {
    // react-markdown parses `[![alt](img)](url)` so the img component is invoked
    // while rendering the children of an outer link. Without this check the
    // click-to-open wrapper below would produce `<a><a><img/></a></a>` and
    // React would refuse to hydrate the resulting DOM.
    const insideLink = useContext(MarkdownInsideLinkContext);
    const imageSrc = typeof src === 'string' ? src : '';
    if (!imageSrc || !isSafeImageSource(imageSrc)) return null;
    const isSvg = imageSrc.startsWith('data:image/svg+xml');
    return (
      <figure>
        <div className={isSvg ? 'reading-workbench-image-scroll' : undefined}>
          {insideLink ? (
            <img
              src={imageSrc}
              alt={alt ?? ''}
              title={title ?? undefined}
              loading="lazy"
              decoding="async"
              referrerPolicy="no-referrer"
              data-svg={isSvg || undefined}
            />
          ) : (
            <a
              href={imageSrc}
              target="_blank"
              rel="noreferrer noopener"
              aria-label="在新标签页查看原图"
              className="reading-workbench-image-link"
            >
              <img
                src={imageSrc}
                alt={alt ?? ''}
                title={title ?? undefined}
                loading="lazy"
                decoding="async"
                referrerPolicy="no-referrer"
                data-svg={isSvg || undefined}
              />
              <span className="reading-workbench-image-zoom">
                <ZoomIn size={16} aria-hidden="true" />
                <span className="reading-workbench-visually-hidden">
                  在新标签页查看原图
                </span>
              </span>
            </a>
          )}
        </div>
        {alt ? (
          <figcaption>{alt}</figcaption>
        ) : null}
      </figure>
    );
  },
  a: ({ href, children, node, className, ...props }) => {
    void node;
    const onLinkClick = useContext(MarkdownLinkContext);
    const backref = 'data-footnote-backref' in props;
    if (!backref && (href?.startsWith('#bib') || href?.startsWith('#user-content-fn-'))) {
      return (
        <ReferenceLink
          {...props}
          href={href}
          label={href.startsWith('#bib') ? '参考文献' : '脚注'}
          className={className}
        >
          {children}
        </ReferenceLink>
      );
    }
    const external = href?.startsWith('https://') || href?.startsWith('http://');
    const linkClass = classNames(
      className,
      backref ? 'reading-workbench-footnote-backref' : 'reading-workbench-link',
    );
    return (
      <MarkdownInsideLinkContext.Provider value={true}>
        <a
          {...props}
          href={href}
          target={external ? '_blank' : undefined}
          rel={external ? 'noreferrer noopener' : undefined}
          onClick={(event) => {
            if (href && onLinkClick) onLinkClick(href, event);
          }}
          className={linkClass}
        >
          {children}
        </a>
      </MarkdownInsideLinkContext.Provider>
    );
  },

  // Citation markers point to a stable list item in the reader-facing
  // bibliography. The marker is intentionally part of the Markdown text so
  // the same target remains keyboard and screen-reader navigable.
  li: ({ children, node, ...props }) => {
    void node;
    const marker = /^\s*\[(\d+)\](?:\s|$)/u.exec(reactNodeText(children));
    return <li {...props} id={marker ? `bib-${marker[1]}` : undefined}>{children}</li>;
  },

  // Long URLs and logs should wrap instead of expanding the reading column.
  pre: ({ children }) => {
    const child = React.Children.toArray(children)[0];
    const childProps = React.isValidElement<{ children?: React.ReactNode }>(child) ? child.props : null;
    const childText = childProps ? React.Children.toArray(childProps.children).join('') : '';
    if (React.isValidElement<{ 'data-mermaid'?: boolean; children?: React.ReactNode }>(child)
      && (Boolean(child.props['data-mermaid']) || isMermaidSource(childText))) {
      return <MermaidDiagram chart={childText.replace(/\n$/u, '')} />;
    }
    return <pre>{children}</pre>;
  },

  code: ({ children, className }) => {
    const value = String(children).replace(/\n$/u, '');
    const language = className?.match(/language-([a-z0-9_-]+)/iu)?.[1]?.toLowerCase();
    if (language === 'mermaid' || isMermaidSource(value)) {
      return <code data-mermaid>{children}</code>;
    }
    return <code className={className}>{children}</code>;
  },

  // 宽表格需要独立的横向滚动容器，否则会顶破 760px 量度。
  table: ({ children }) => (
    <div className="reading-workbench-table-scroll" role="region" aria-label="可横向滚动的表格" tabIndex={0}>
      <p role="note">表格可左右滑动查看</p>
      <table>{children}</table>
    </div>
  ),
  th: ({ children }) => <th>{children}</th>,
};

export default function MarkdownContent({
  content,
  sx,
  compact = false,
  onLinkClick,
  compactCitations = false,
  citationSources = [],
}: {
  content: string;
  sx?: SxProps<Theme>;
  /** Research/editor surfaces use a denser 15px reading measure. */
  compact?: boolean;
  /** Optional surface-specific link interception; ordinary links remain new-tab links by default. */
  onLinkClick?: MarkdownLinkClickHandler;
  /** Compact source-backed external links into reader-facing bibliography markers. */
  compactCitations?: boolean;
  citationSources?: readonly ResearchCitationSource[];
}) {
  const displayContent = compactCitations
    ? compactResearchCitations(content, citationSources)
    : content;

  return (
    <div
      className={classNames(
        'reading-workbench-markdown',
        compact ? 'reading-measure-compact' : undefined,
      )}
      style={Array.isArray(sx) ? undefined : sx as React.CSSProperties | undefined}
    >
      <MarkdownRenderer
        content={displayContent}
        components={components}
        onLinkClick={onLinkClick}
        urlTransform={transformRendererUrl}
      >
        {({ math }) => (math ? <MarkdownMathStyles /> : null)}
      </MarkdownRenderer>
    </div>
  );
}
