# 主管收件箱（trine 扩展）

只显示主管推给 Carl 的消息（`~/.claude-float/inbox.json`），新的在前、未读高亮；
点「朗读」用手机/PWA 的 `speechSynthesis` 播报，「已读 / 全部已读」原子更新 `read` 字段。

## 安装

```bash
cd E:/develop/code/trine
bun run apps/agent/src/cli.ts ext validate extensions/supervisor-inbox
bun run apps/agent/src/cli.ts ext add extensions/supervisor-inbox
```

agent 运行时立即生效，不需要重启。之后在 trine 网页「设置 → 扩展」里确认已启用；
网页需要支持 `speak` 特性（本仓库 `packages/core` 的 `EXT_FEATURES`）才会下发朗读动作。

入口：会话页头部的扩展按钮，或会话列表工作区组头「⋯ → 扩展面板…」，选「主管收件箱」。

## 可选配置

`~/.trine/supervisor-inbox.json`（不存在就用默认值）：

```json
{ "rate": 1.1, "supervisorSessionId": "当前主管会话 id" }
```

`rate` 是语速倍率（0.5–2，1 为正常）。也可以由网页端在 localStorage 的
`trine.speak.rate` 里设置默认值；扩展动作里的 `rate` 优先。

`supervisorSessionId` 会写进每条视图 item 的 `sessions` 引用，手机助手
（`/assistant`）用它把回复目标锁到主管会话，而不是按「最近活动」猜。
`auto_rotate.py` 每次轮换新主管会话时会同步更新这个字段。

## 分页

`view` 的 `args.query` 支持 `limit=<条数>`（1–200），只下发最近 N 条消息；
section 标题里的「共 Y」与未读数仍按全部消息统计。手机助手默认 `limit=20`，
点「加载更早消息」再扩大窗口；不带 `limit` 时保持旧行为（返回全部条目）。

## 与 claude-float 的边界

- 只读 `inbox.json`；标已读时使用与 claude-float `inbox.js` **相同**的 `<file>.lock` 协议、
  「临时文件 + rename」原子替换、200 条上限与字段格式，不会和浮窗 / push.js 抢坏文件。
- 不改 claude-float 的语音链路；朗读完全在浏览器本地完成，不联网、不上传文本。
