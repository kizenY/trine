/**
 * 结构化 JSON / EIP-712 折叠卡片。
 *
 * 内容全部来自 assistant 文本，不可信：只用 React 文本节点渲染（不拼 HTML、不用
 * dangerouslySetInnerHTML），对象每一层可折叠；单层最多渲染 100 项，单个字符串预览最多
 * 1200 字符（完整内容在「原文」与复制里），大载荷不会撑爆 DOM。
 * EIP-712（eth_signTypedData_v4 载荷）额外分成 域 / 类型 / 消息 三段，primaryType 直接标在头部。
 */
import { useEffect, useRef, useState } from 'react';
import { BracesIcon, CheckIcon, ChevronRightIcon, CopyIcon, ShieldCheckIcon } from 'lucide-react';
import { copyText } from '@/lib/clipboard.ts';
import { cn } from '@/lib/utils.ts';
import { isEip712, type Eip712Data, type JsonValue } from './rich-content.ts';

const MAX_CHILDREN_RENDERED = 100;
const MAX_STRING_PREVIEW = 1200;

function isRecord(value: JsonValue): value is { [key: string]: JsonValue } {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function summarize(value: JsonValue): string {
  if (Array.isArray(value)) return `${value.length} 项`;
  if (isRecord(value)) return `${Object.keys(value).length} 个字段`;
  return '';
}

function Primitive({ value }: { value: JsonValue }): React.JSX.Element {
  if (typeof value === 'string') {
    const long = value.length > MAX_STRING_PREVIEW;
    return (
      <span className="text-green min-w-0 break-all whitespace-pre-wrap">
        "{long ? value.slice(0, MAX_STRING_PREVIEW) : value}"
        {long && <span className="text-text-3"> …（共 {value.length} 字符，完整内容见「原文」）</span>}
      </span>
    );
  }
  if (typeof value === 'number') return <span className="text-blue break-all">{String(value)}</span>;
  if (typeof value === 'boolean') return <span className="text-amber">{String(value)}</span>;
  return <span className="text-text-3">null</span>;
}

function JsonNode({
  name,
  value,
  depth,
  defaultExpandDepth,
}: {
  name: string | undefined;
  value: JsonValue;
  depth: number;
  defaultExpandDepth: number;
}): React.JSX.Element {
  const container = Array.isArray(value) || isRecord(value);
  const [open, setOpen] = useState(depth < defaultExpandDepth);
  const [showAll, setShowAll] = useState(false);

  if (!container) {
    return (
      <div data-testid="json-row" className="flex min-w-0 gap-1.5 py-px font-mono text-[12px] leading-[1.55]">
        {name !== undefined && <span className="text-text-3 shrink-0">{name}:</span>}
        <Primitive value={value} />
      </div>
    );
  }

  const entries: [string, JsonValue][] = Array.isArray(value)
    ? value.map((v, i) => [String(i), v])
    : Object.entries(value);
  const shown = showAll ? entries : entries.slice(0, MAX_CHILDREN_RENDERED);
  const bracket = Array.isArray(value) ? ['[', ']'] : ['{', '}'];
  const hidden = entries.length - shown.length;

  return (
    <div data-testid="json-node" className="min-w-0">
      <button
        type="button"
        data-testid="json-toggle"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="hover:bg-surface-3 flex w-full min-w-0 items-start gap-1 rounded px-0.5 text-left font-mono text-[12px] leading-[1.55]"
      >
        <ChevronRightIcon
          aria-hidden
          className={cn('text-text-3 mt-0.5 size-3 shrink-0 transition-transform', open && 'rotate-90')}
        />
        {name !== undefined && <span className="text-brand-ink shrink-0 break-all">{name}:</span>}
        <span className="text-text-3 min-w-0 break-all">
          {bracket[0]}
          {summarize(value)}
          {open ? '' : ' …'}
          {bracket[1]}
        </span>
      </button>
      {open && (
        <div className="border-border ml-[5px] border-l pt-0.5 pl-3">
          {shown.map(([key, child]) => (
            <JsonNode key={key} name={key} value={child} depth={depth + 1} defaultExpandDepth={defaultExpandDepth} />
          ))}
          {hidden > 0 && (
            <button
              type="button"
              data-testid="json-show-more"
              className="text-brand-ink hover:underline mt-0.5 font-mono text-[11.5px]"
              onClick={() => setShowAll(true)}
            >
              显示余下 {hidden} 项
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export function JsonTree({
  value,
  defaultExpandDepth = 1,
  rootName,
}: {
  value: JsonValue;
  defaultExpandDepth?: number;
  rootName?: string;
}): React.JSX.Element {
  return (
    <div data-testid="json-tree" className="min-w-0">
      <JsonNode name={rootName} value={value} depth={0} defaultExpandDepth={defaultExpandDepth} />
    </div>
  );
}

function Eip712Section({ title, value, defaultExpandDepth }: { title: string; value: JsonValue; defaultExpandDepth: number }): React.JSX.Element {
  return (
    <section data-testid="eip712-section" className="border-border border-t px-1 py-2 first:border-t-0">
      <div className="text-text-2 mb-1 text-[11.5px] font-medium">{title}</div>
      <JsonTree value={value} defaultExpandDepth={defaultExpandDepth} />
    </section>
  );
}

function Eip712View({ data }: { data: Eip712Data }): React.JSX.Element {
  const extras: { [key: string]: JsonValue } = {};
  for (const [key, value] of Object.entries(data as unknown as Record<string, JsonValue>)) {
    if (key !== 'domain' && key !== 'types' && key !== 'primaryType' && key !== 'message') extras[key] = value;
  }
  const hasExtras = Object.keys(extras).length > 0;
  return (
    <div className="-mx-1">
      {data.domain !== undefined && Object.keys(data.domain).length > 0 && (
        <Eip712Section title="域（domain）" value={data.domain} defaultExpandDepth={2} />
      )}
      <Eip712Section title="类型（types）" value={data.types} defaultExpandDepth={0} />
      <Eip712Section title="消息（message）" value={data.message} defaultExpandDepth={2} />
      {hasExtras && <Eip712Section title="其他字段" value={extras} defaultExpandDepth={1} />}
    </div>
  );
}

export function StructuredJsonCard({ value, source }: { value: JsonValue; source: string }): React.JSX.Element {
  const eipData: Eip712Data | undefined = isEip712(value) ? (value as Eip712Data) : undefined;
  const eip = eipData !== undefined;
  const [showRaw, setShowRaw] = useState(false);
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(
    () => () => {
      if (timer.current !== undefined) clearTimeout(timer.current);
    },
    [],
  );
  const copy = (): void => {
    void copyText(source)
      .then(() => {
        setCopied(true);
        if (timer.current !== undefined) clearTimeout(timer.current);
        timer.current = setTimeout(() => setCopied(false), 1600);
      })
      .catch(() => {});
  };

  return (
    <div
      data-testid="json-card"
      data-kind={eip ? 'eip712' : 'json'}
      className="border-border bg-surface my-2 max-w-full overflow-hidden rounded-lg border"
    >
      <div className="border-border bg-surface-2 flex flex-wrap items-center gap-x-2 gap-y-1 border-b px-3 py-2">
        {eipData !== undefined ? (
          <ShieldCheckIcon className="text-brand-ink size-4 shrink-0" aria-hidden />
        ) : (
          <BracesIcon className="text-brand-ink size-4 shrink-0" aria-hidden />
        )}
        <span className="text-text text-[12.5px] font-medium">{eipData !== undefined ? 'EIP-712 结构化数据' : 'JSON'}</span>
        {eipData !== undefined ? (
          <code
            data-testid="eip712-primary-type"
            className="bg-surface-3 text-text-2 rounded px-1.5 py-px font-mono text-[11px]"
            title="primaryType"
          >
            {eipData.primaryType}
          </code>
        ) : (
          <span className="text-text-3 text-[11px]">{summarize(value)}</span>
        )}
        <span className="ml-auto flex items-center gap-1">
          <button
            type="button"
            data-testid="json-toggle-raw"
            aria-pressed={showRaw}
            className="text-text-3 hover:text-text hover:bg-surface-3 rounded px-1.5 py-1 text-[11.5px] transition-colors"
            onClick={() => setShowRaw((v) => !v)}
          >
            {showRaw ? '结构化' : '原文'}
          </button>
          <button
            type="button"
            data-testid="json-copy"
            aria-label={copied ? '已复制' : '复制 JSON'}
            title={copied ? '已复制' : '复制 JSON'}
            className="text-text-3 hover:text-text hover:bg-surface-3 flex items-center gap-1 rounded px-1.5 py-1 text-[11.5px] transition-colors"
            onClick={copy}
          >
            {copied ? <CheckIcon className="size-3.5 text-green" aria-hidden /> : <CopyIcon className="size-3.5" aria-hidden />}
            {copied ? '已复制' : '复制'}
          </button>
        </span>
      </div>
      <div className="max-h-[420px] overflow-auto px-3 py-2">
        {showRaw ? (
          <pre data-testid="json-raw" className="text-text-2 font-mono text-[12px] leading-[1.5] break-all whitespace-pre-wrap">
            {source}
          </pre>
        ) : eipData !== undefined ? (
          <Eip712View data={eipData} />
        ) : (
          <JsonTree value={value} defaultExpandDepth={2} />
        )}
      </div>
    </div>
  );
}
