/**
 * 链接卡片：独立成段的 http(s) 裸链接。纯本地展示（域名 + 路径 + 打开/复制），
 * 不抓取标题、不加载 favicon——保持零远端请求约束。
 */
import { useEffect, useRef, useState } from 'react';
import { CheckIcon, CopyIcon, ExternalLinkIcon, LinkIcon } from 'lucide-react';
import { copyText } from '@/lib/clipboard.ts';
import { parseHttpUrl } from './rich-content.ts';

function displayPath(url: URL): string {
  const path = url.pathname === '/' ? '' : url.pathname;
  return `${path}${url.search}${url.hash}`;
}

export function LinkCard({ url }: { url: string }): React.JSX.Element | null {
  const parsed = parseHttpUrl(url);
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(
    () => () => {
      if (timer.current !== undefined) clearTimeout(timer.current);
    },
    [],
  );
  if (parsed === undefined) return null;

  const href = parsed.href;
  const host = parsed.hostname.replace(/^www\./i, '');
  const path = displayPath(parsed);
  const copy = (): void => {
    void copyText(href)
      .then(() => {
        setCopied(true);
        if (timer.current !== undefined) clearTimeout(timer.current);
        timer.current = setTimeout(() => setCopied(false), 1600);
      })
      .catch(() => {});
  };

  return (
    <div
      data-testid="link-card"
      data-host={host}
      className="border-border bg-surface-2/70 hover:bg-surface-2 my-2 flex max-w-full items-center gap-2.5 rounded-lg border px-3 py-2 transition-colors"
    >
      <span className="bg-surface text-brand-ink border-border flex size-9 shrink-0 items-center justify-center rounded-md border">
        <LinkIcon className="size-4" aria-hidden />
      </span>
      <span className="min-w-0 flex-1">
        <span className="text-text block truncate text-[13px] font-medium">{host}</span>
        <span className="text-text-3 block truncate font-mono text-[11.5px]" title={href}>
          {path === '' ? href : path}
        </span>
      </span>
      <button
        type="button"
        data-testid="link-card-copy"
        aria-label={copied ? '已复制链接' : '复制链接'}
        title={copied ? '已复制' : '复制链接'}
        className="text-text-3 hover:text-text hover:bg-surface flex size-9 shrink-0 items-center justify-center rounded-md transition-colors"
        onClick={copy}
      >
        {copied ? <CheckIcon className="size-4 text-green" aria-hidden /> : <CopyIcon className="size-4" aria-hidden />}
      </button>
      <a
        data-testid="link-card-open"
        href={href}
        target="_blank"
        rel="noopener noreferrer nofollow"
        aria-label={`打开 ${host}`}
        title="新标签打开"
        className="text-brand-ink hover:bg-surface border-border flex size-9 shrink-0 items-center justify-center rounded-md border transition-colors"
      >
        <ExternalLinkIcon className="size-4" aria-hidden />
      </a>
    </div>
  );
}
