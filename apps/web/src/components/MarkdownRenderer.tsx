'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import ReactMarkdown, { type Options } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';

import { prepareContent } from '@/lib/markdown-content';

export type MarkdownRendererProps = {
  content: string;
  components: NonNullable<Options['components']>;
  onLinkClick?: (href: string, event: React.MouseEvent<HTMLAnchorElement>) => void;
  children: (active: ActiveMarkdownFeatures) => React.ReactNode;
  urlTransform?: Options['urlTransform'];
};

export type ActiveMarkdownFeatures = {
  math: boolean;
  code: boolean;
};

const HAS_MATH = /(?:^|[^\\])\$(?:\$|[^$\n])|\\\(|\\\[/u;
const HAS_FENCED_CODE = /(?:^|\n)\s*(?:```|~~~)[^\n]*\n/u;

export function detectMarkdownFeatures(content: string): ActiveMarkdownFeatures {
  return {
    math: HAS_MATH.test(content),
    code: HAS_FENCED_CODE.test(content),
  };
}

type HighlightOptions = {
  languages: Record<string, unknown>;
};

async function loadHighlightOptions(): Promise<HighlightOptions> {
  const [bash, c, cpp, csharp, css, go, java, javascript, json, kotlin, markdown] = await Promise.all([
    import('highlight.js/lib/languages/bash'),
    import('highlight.js/lib/languages/c'),
    import('highlight.js/lib/languages/cpp'),
    import('highlight.js/lib/languages/csharp'),
    import('highlight.js/lib/languages/css'),
    import('highlight.js/lib/languages/go'),
    import('highlight.js/lib/languages/java'),
    import('highlight.js/lib/languages/javascript'),
    import('highlight.js/lib/languages/json'),
    import('highlight.js/lib/languages/kotlin'),
    import('highlight.js/lib/languages/markdown'),
  ]);
  const [php, python, ruby, rust, shell, sql, typescript, xml, yaml, diff] = await Promise.all([
    import('highlight.js/lib/languages/php'),
    import('highlight.js/lib/languages/python'),
    import('highlight.js/lib/languages/ruby'),
    import('highlight.js/lib/languages/rust'),
    import('highlight.js/lib/languages/shell'),
    import('highlight.js/lib/languages/sql'),
    import('highlight.js/lib/languages/typescript'),
    import('highlight.js/lib/languages/xml'),
    import('highlight.js/lib/languages/yaml'),
    import('highlight.js/lib/languages/diff'),
  ]);
  return {
    languages: {
      bash: bash.default,
      c: c.default,
      cpp: cpp.default,
      csharp: csharp.default,
      css: css.default,
      diff: diff.default,
      go: go.default,
      java: java.default,
      javascript: javascript.default,
      json: json.default,
      kotlin: kotlin.default,
      markdown: markdown.default,
      php: php.default,
      python: python.default,
      ruby: ruby.default,
      rust: rust.default,
      shell: shell.default,
      sql: sql.default,
      typescript: typescript.default,
      xml: xml.default,
      yaml: yaml.default,
    },
  };
}

export function MarkdownRenderer({
  content,
  components,
  onLinkClick,
  children,
  urlTransform = safeMarkdownUrl,
}: MarkdownRendererProps) {
  const prepared = useMemo(() => prepareContent(content), [content]);
  const { math: hasMath, code: hasCode } = detectMarkdownFeatures(prepared);
  const [highlightOptions, setHighlightOptions] = useState<HighlightOptions | null>(null);
  const [extensions, setExtensions] = useState<{
    katex: ((...args: never[]) => unknown) | null;
    highlight: ((...args: never[]) => unknown) | null;
  }>({ katex: null, highlight: null });
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    if (!hasMath) return;
    void import(/* webpackIgnore: true */ 'katex/dist/katex.min.css' as string);
    void import('rehype-katex').then((module) => {
      if (mounted.current) setExtensions((current) => ({ ...current, katex: module.default }));
    });
    return undefined;
  }, [hasMath]);

  useEffect(() => {
    if (!hasCode) return;
    void Promise.all([import('rehype-highlight'), loadHighlightOptions()]).then(([module, options]) => {
      if (!mounted.current) return;
      setHighlightOptions(options);
      setExtensions((current) => ({ ...current, highlight: module.default }));
    });
    return undefined;
  }, [hasCode]);

  const rehypePlugins = useMemo<NonNullable<Options['rehypePlugins']>>(() => {
    const plugins: NonNullable<Options['rehypePlugins']> = [];
    if (hasMath && extensions.katex) {
      plugins.push([extensions.katex as never, { output: 'html', strict: 'ignore' }]);
    }
    if (hasCode && extensions.highlight) {
      plugins.push([extensions.highlight as never, highlightOptions ?? undefined]);
    }
    return plugins;
  }, [extensions.highlight, extensions.katex, hasCode, hasMath, highlightOptions]);

  return (
    <MarkdownLinkContext.Provider value={onLinkClick}>
      {children({ math: hasMath && Boolean(extensions.katex), code: hasCode && Boolean(extensions.highlight) })}
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkMath]}
        rehypePlugins={rehypePlugins}
        skipHtml
        urlTransform={urlTransform}
        components={components}
      >
        {prepared}
      </ReactMarkdown>
    </MarkdownLinkContext.Provider>
  );
}

export const MarkdownLinkContext = React.createContext<
  ((href: string, event: React.MouseEvent<HTMLAnchorElement>) => void) | undefined
>(undefined);

const SAFE_URL_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);

export function safeMarkdownUrl(value: string): string {
  try {
    const parsed = new URL(value, 'https://markdown.invalid');
    if (SAFE_URL_PROTOCOLS.has(parsed.protocol)) return value;
  } catch {
    // Invalid URLs are omitted by react-markdown.
  }
  return '';
}
