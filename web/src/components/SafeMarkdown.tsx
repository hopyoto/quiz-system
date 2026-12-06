import React from 'react';

interface SafeMarkdownProps {
  content: string;
  className?: string;
}

/**
 * Strictly allow only http: and https: absolute URLs; block javascript:, data:, vbscript:, file:, etc.
 */
export function sanitizeHttpUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\x00-\x1F\x7F]/.test(trimmed)) {
    return null;
  }
  if (!/^https?:\/\//i.test(trimmed)) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

/**
 * Render inline markdown (`code`, **bold**, *italic*, [label](https://...)) purely with React JSX nodes.
 * Preserves `<`, `>`, `&` literally without dangerouslySetInnerHTML, and blocks non-HTTP(S) schemes.
 */
function renderInline(text: string, keyPrefix: string): React.ReactNode[] {
  const tokenRegex =
    /(`[^`\n]+`|\*\*[^*\n]+\*\*|\*[^*\n]+\*|\[([^\]\n]+)\]\(([^)\s\n]+)\))/g;
  const nodes: React.ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let partIdx = 0;

  while ((match = tokenRegex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }
    const token = match[0];
    const key = `${keyPrefix}-${partIdx}`;
    partIdx += 1;

    if (token.startsWith('`') && token.endsWith('`')) {
      nodes.push(
        <code
          key={key}
          className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[0.88em] text-indigo-700"
        >
          {token.slice(1, -1)}
        </code>
      );
    } else if (token.startsWith('**') && token.endsWith('**')) {
      nodes.push(
        <strong key={key} className="font-semibold text-slate-900">
          {token.slice(2, -2)}
        </strong>
      );
    } else if (token.startsWith('*') && token.endsWith('*')) {
      nodes.push(
        <em key={key} className="italic">
          {token.slice(1, -1)}
        </em>
      );
    } else if (match[2] !== undefined && match[3] !== undefined) {
      const linkLabel = match[2];
      const safeHref = sanitizeHttpUrl(match[3]);
      if (safeHref) {
        nodes.push(
          <a
            key={key}
            href={safeHref}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(e) => e.stopPropagation()}
            className="font-medium text-indigo-600 underline decoration-indigo-300 underline-offset-2 hover:text-indigo-800"
          >
            {linkLabel}
          </a>
        );
      } else {
        // Unsafe scheme (e.g. javascript:, data:) falls back to inert plain text.
        nodes.push(token);
      }
    } else {
      nodes.push(token);
    }

    lastIndex = match.index + token.length;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }

  return nodes;
}

function renderTextLines(lines: string[], keyPrefix: string): React.ReactNode {
  return lines.map((line, idx) => (
    <React.Fragment key={`${keyPrefix}-l-${idx}`}>
      {idx > 0 && <br />}
      {renderInline(line, `${keyPrefix}-l-${idx}`)}
    </React.Fragment>
  ));
}

function renderBlock(blockText: string, blockIdx: number): React.ReactNode {
  const lines = blockText.split('\n');
  const trimmedLines = lines.map((l) => l.trimEnd());

  if (trimmedLines.every((l) => /^\s*[-*]\s+/.test(l))) {
    return (
      <ul key={`b-${blockIdx}`} className="my-1.5 list-disc space-y-1 pl-5">
        {trimmedLines.map((l, idx) => (
          <li key={`b-${blockIdx}-ul-${idx}`}>
            {renderInline(l.replace(/^\s*[-*]\s+/, ''), `b-${blockIdx}-ul-${idx}`)}
          </li>
        ))}
      </ul>
    );
  }

  if (trimmedLines.every((l) => /^\s*\d+\.\s+/.test(l))) {
    return (
      <ol key={`b-${blockIdx}`} className="my-1.5 list-decimal space-y-1 pl-5">
        {trimmedLines.map((l, idx) => (
          <li key={`b-${blockIdx}-ol-${idx}`}>
            {renderInline(l.replace(/^\s*\d+\.\s+/, ''), `b-${blockIdx}-ol-${idx}`)}
          </li>
        ))}
      </ol>
    );
  }

  return (
    <p key={`b-${blockIdx}`} className="my-1.5 first:mt-0 last:mb-0">
      {renderTextLines(trimmedLines, `b-${blockIdx}`)}
    </p>
  );
}

/**
 * Pure React JSX Markdown renderer without dangerouslySetInnerHTML.
 */
export default function SafeMarkdown({ content, className = '' }: SafeMarkdownProps) {
  const normalized = content.replace(/\r\n/g, '\n').trim();
  if (!normalized) return null;

  const segments: Array<{ kind: 'code' | 'text'; value: string }> = [];
  const fenceRegex = /```[^\n]*\n([\s\S]*?)```/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = fenceRegex.exec(normalized)) !== null) {
    if (match.index > lastIndex) {
      segments.push({ kind: 'text', value: normalized.slice(lastIndex, match.index) });
    }
    segments.push({ kind: 'code', value: match[1] });
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < normalized.length) {
    segments.push({ kind: 'text', value: normalized.slice(lastIndex) });
  }

  return (
    <div className={`leading-relaxed break-words ${className}`}>
      {segments.map((seg, segIdx) => {
        if (seg.kind === 'code') {
          return (
            <pre
              key={`seg-${segIdx}`}
              className="my-2 overflow-x-auto rounded-lg bg-slate-900 p-3 font-mono text-xs text-slate-100"
            >
              <code>{seg.value.replace(/\n$/, '')}</code>
            </pre>
          );
        }

        const blocks = seg.value
          .split(/\n{2,}/)
          .map((b) => b.trim())
          .filter(Boolean);

        return (
          <React.Fragment key={`seg-${segIdx}`}>
            {blocks.map((block, blockIdx) => renderBlock(block, segIdx * 1000 + blockIdx))}
          </React.Fragment>
        );
      })}
    </div>
  );
}
