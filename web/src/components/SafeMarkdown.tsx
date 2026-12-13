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

const SAFE_FORMULA_ALLOWED_CHARS = /^[A-Za-z0-9+\-=/.,()%\s_{}^πΔηαβγμ×∝≈≤≥±→]+$/;
const FORMULA_TEXT_CMD_REGEX = /\\text\{([^{}\n]{1,40})\}/g;
const FORMULA_SYMBOL_MAP: Record<string, string> = {
  '\\pi': 'π',
  '\\Delta': 'Δ',
  '\\eta': 'η',
  '\\alpha': 'α',
  '\\beta': 'β',
  '\\gamma': 'γ',
  '\\mu': 'μ',
  '\\times': '×',
  '\\propto': '∝',
  '\\approx': '≈',
  '\\leq': '≤',
  '\\le': '≤',
  '\\geq': '≥',
  '\\ge': '≥',
  '\\pm': '±',
  '\\rightarrow': '→',
  '\\to': '→',
};
const FORMULA_SYMBOL_REGEX =
  /\\(?:pi|Delta|eta|alpha|beta|gamma|mu|times|propto|approx|leq|le|geq|ge|pm|rightarrow|to)\b/g;
const FORMULA_SCRIPT_TOKEN_REGEX =
  /(_\{([^{}]{1,12})\}|_([A-Za-z0-9+-])|\^\{([^{}]{1,12})\}|\^([A-Za-z0-9+-]))/g;

/**
 * Lightweight, strictly whitelisted pure-JSX chemical / physiological formula renderer
 * for inline `$...$` snippets (e.g., `$O_2$`, `$CO_2$`, `$PaO_2$`, `$H^+$`, `$Ca^{2+}$`, `$\text{SpO}_2$`).
 * Returns `null` for non-matching or malformed expressions so callers fall back safely to plain text.
 */
function renderSafeInlineFormula(rawInner: string, keyPrefix: string): React.ReactNode | null {
  if (!rawInner || rawInner.length > 80 || /^\s|\s$/.test(rawInner)) {
    return null;
  }

  let hasFormulaSyntax = false;
  const unwrapped = rawInner
    .replace(FORMULA_TEXT_CMD_REGEX, (_full, innerText: string) => {
      hasFormulaSyntax = true;
      return innerText;
    })
    .replace(FORMULA_SYMBOL_REGEX, (sym) => {
      hasFormulaSyntax = true;
      return FORMULA_SYMBOL_MAP[sym] ?? sym;
    });

  const hasScriptMarker = /[_^]/.test(unwrapped);
  if (!hasFormulaSyntax && !hasScriptMarker) {
    return null;
  }

  if (!SAFE_FORMULA_ALLOWED_CHARS.test(unwrapped)) {
    return null;
  }

  const parts: React.ReactNode[] = [];
  let lastIdx = 0;
  let partIdx = 0;
  FORMULA_SCRIPT_TOKEN_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = FORMULA_SCRIPT_TOKEN_REGEX.exec(unwrapped)) !== null) {
    if (match.index > lastIdx) {
      const plain = unwrapped.slice(lastIdx, match.index);
      if (/[{}^_]/.test(plain)) {
        return null;
      }
      parts.push(plain);
    }

    const subText = match[2] ?? match[3];
    const supText = match[4] ?? match[5];
    const partKey = `${keyPrefix}-f-${partIdx}`;
    partIdx += 1;

    if (subText !== undefined) {
      parts.push(<sub key={partKey}>{subText}</sub>);
    } else if (supText !== undefined) {
      parts.push(<sup key={partKey}>{supText}</sup>);
    }

    lastIdx = match.index + match[0].length;
  }

  if (lastIdx < unwrapped.length) {
    const tail = unwrapped.slice(lastIdx);
    if (/[{}^_]/.test(tail)) {
      return null;
    }
    parts.push(tail);
  }

  return <span key={keyPrefix}>{parts}</span>;
}

/**
 * Render inline markdown (`code`, **bold**, *italic*, [label](https://...), and safe `$...$` formulas)
 * purely with React JSX nodes. Preserves `<`, `>`, `&` literally without dangerouslySetInnerHTML,
 * and blocks non-HTTP(S) schemes.
 */
function renderInline(text: string, keyPrefix: string, depth = 0): React.ReactNode[] {
  const tokenRegex =
    /(`[^`\n]+`|\*\*[^*\n]+\*\*|\*[^*\n]+\*|\[([^\]\n]+)\]\(([^)\s\n]+)\)|\$([^$\n]{1,80})\$)/g;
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
      const inner = token.slice(2, -2);
      nodes.push(
        <strong key={key} className="font-semibold text-slate-900">
          {depth < 1 ? renderInline(inner, `${key}-b`, depth + 1) : inner}
        </strong>
      );
    } else if (token.startsWith('*') && token.endsWith('*')) {
      const inner = token.slice(1, -1);
      nodes.push(
        <em key={key} className="italic">
          {depth < 1 ? renderInline(inner, `${key}-i`, depth + 1) : inner}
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
    } else if (match[4] !== undefined) {
      const formulaNode = renderSafeInlineFormula(match[4], key);
      nodes.push(formulaNode ?? token);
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

const UNORDERED_LIST_LINE_REGEX = /^\s*[-*]\s+/;
const ORDERED_LIST_LINE_REGEX = /^\s*\d+\.\s+/;

type SubBlock =
  | { kind: 'p'; lines: string[] }
  | { kind: 'ul'; lines: string[] }
  | { kind: 'ol'; lines: string[] };

function renderBlock(blockText: string, blockIdx: number): React.ReactNode {
  const trimmedLines = blockText.split('\n').map((l) => l.trimEnd());
  const subBlocks: SubBlock[] = [];

  for (const line of trimmedLines) {
    let kind: SubBlock['kind'] = 'p';
    if (UNORDERED_LIST_LINE_REGEX.test(line)) {
      kind = 'ul';
    } else if (ORDERED_LIST_LINE_REGEX.test(line)) {
      kind = 'ol';
    }

    const prev = subBlocks[subBlocks.length - 1];
    if (prev && prev.kind === kind) {
      prev.lines.push(line);
    } else {
      subBlocks.push({ kind, lines: [line] });
    }
  }

  return (
    <React.Fragment key={`b-${blockIdx}`}>
      {subBlocks.map((sub, subIdx) => {
        const subKey = `b-${blockIdx}-s-${subIdx}`;
        if (sub.kind === 'ul') {
          return (
            <ul key={subKey} className="my-1.5 list-disc space-y-1 pl-5">
              {sub.lines.map((l, idx) => (
                <li key={`${subKey}-ul-${idx}`}>
                  {renderInline(l.replace(UNORDERED_LIST_LINE_REGEX, ''), `${subKey}-ul-${idx}`)}
                </li>
              ))}
            </ul>
          );
        }
        if (sub.kind === 'ol') {
          return (
            <ol key={subKey} className="my-1.5 list-decimal space-y-1 pl-5">
              {sub.lines.map((l, idx) => (
                <li key={`${subKey}-ol-${idx}`}>
                  {renderInline(l.replace(ORDERED_LIST_LINE_REGEX, ''), `${subKey}-ol-${idx}`)}
                </li>
              ))}
            </ol>
          );
        }
        return (
          <p key={subKey} className="my-1.5 first:mt-0 last:mb-0">
            {renderTextLines(sub.lines, subKey)}
          </p>
        );
      })}
    </React.Fragment>
  );
}

/**
 * Pure React JSX Markdown renderer without dangerouslySetInnerHTML.
 */
function SafeMarkdown({ content, className = '' }: SafeMarkdownProps) {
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

export default React.memo(SafeMarkdown);
