/**
 * 助手页的轻量 Markdown 渲染（Carl 自己的消息气泡用）：只渲染 parseMarkdown 产出的
 * React 节点，不用 dangerouslySetInnerHTML。链接新窗口打开且带 noopener，点击不冒泡。
 * 主管回复气泡改用完整 Markdown（表格 / 代码高亮 / 富内容卡片 / 图片灯箱）。
 */
import { Fragment } from 'react';
import { parseMarkdown, type InlineNode } from '@/lib/assistant-markdown.ts';
import { cn } from '@/lib/utils.ts';

function renderInline(nodes: readonly InlineNode[], inverse: boolean, keyPrefix: string): React.ReactNode[] {
  return nodes.map((node, index) => {
    const key = `${keyPrefix}-${index}`;
    if (node.type === 'text') {
      return node.text.split('\n').map((part, lineIndex) => (
        <Fragment key={`${key}-${lineIndex}`}>
          {lineIndex > 0 && <br />}
          {part}
        </Fragment>
      ));
    }
    if (node.type === 'code') {
      return (
        <code
          key={key}
          className={cn(
            'rounded px-1 py-0.5 font-mono text-[12.5px]',
            inverse ? 'bg-black/20' : 'bg-surface-2 border-border border',
          )}
        >
          {node.text}
        </code>
      );
    }
    if (node.type === 'bold') {
      return (
        <strong key={key} className="font-semibold">
          {renderInline(node.children, inverse, key)}
        </strong>
      );
    }
    return (
      <a
        key={key}
        href={node.href}
        target="_blank"
        rel="noopener noreferrer nofollow"
        onClick={(event) => event.stopPropagation()}
        className={cn(
          'underline underline-offset-2',
          inverse ? 'text-brand-fg decoration-brand-fg/70' : 'text-brand-ink decoration-brand-ink/70',
        )}
      >
        {renderInline(node.children, inverse, key)}
      </a>
    );
  });
}

export function LiteMarkdown({
  text,
  inverse = false,
  className,
}: {
  text: string;
  /** 放在 brand 底色气泡里时用浅色链接和半透明代码底 */
  inverse?: boolean;
  className?: string;
}): React.JSX.Element {
  const blocks = parseMarkdown(text);
  return (
    <div className={cn('min-w-0 space-y-1.5 break-words whitespace-normal [overflow-wrap:anywhere]', className)}>
      {blocks.map((block, index) => {
        const key = `b-${index}`;
        if (block.type === 'paragraph') {
          return <p key={key}>{renderInline(block.inline, inverse, key)}</p>;
        }
        if (block.type === 'heading') {
          const headingClass =
            block.level === 1 ? 'text-[15px] font-semibold' : block.level === 2 ? 'text-[14px] font-semibold' : 'text-[13.5px] font-semibold';
          const content = renderInline(block.inline, inverse, key);
          if (block.level === 1) {
            return (
              <h2 key={key} className={headingClass}>
                {content}
              </h2>
            );
          }
          if (block.level === 2) {
            return (
              <h3 key={key} className={headingClass}>
                {content}
              </h3>
            );
          }
          return (
            <h4 key={key} className={headingClass}>
              {content}
            </h4>
          );
        }
        if (block.type === 'code') {
          return (
            <pre
              key={key}
              className={cn(
                'overflow-x-auto rounded-md p-2 font-mono text-[12px] leading-relaxed',
                inverse ? 'bg-black/20' : 'bg-surface-2 border-border border',
              )}
            >
              <code>{block.text}</code>
            </pre>
          );
        }
        if (block.type === 'list') {
          const items = block.items.map((item, itemIndex) => (
            <li key={itemIndex}>{renderInline(item, inverse, `${key}-${itemIndex}`)}</li>
          ));
          return block.ordered ? (
            <ol key={key} className="list-decimal space-y-0.5 pl-4">
              {items}
            </ol>
          ) : (
            <ul key={key} className="list-disc space-y-0.5 pl-4">
              {items}
            </ul>
          );
        }
        return (
          <blockquote
            key={key}
            className={cn(
              'border-l-2 pl-2',
              inverse ? 'border-brand-fg/50 text-brand-fg/90' : 'border-border text-text-2',
            )}
          >
            {renderInline(block.inline, inverse, key)}
          </blockquote>
        );
      })}
    </div>
  );
}
