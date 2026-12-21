/**
 * Web Push（PWA 通知）设置：系统权限是总闸，下面按类别拆成两个开关。
 *
 * - 会话通知：其他会话的 run_done / permission / error；
 * - 主管通知：主管会话的推送（由 SW 按 AssistantView 写入的主管 id 识别）。
 *
 * 只关一个类别时保留浏览器订阅，只把 prefs 写进 IndexedDB 让 SW 过滤；
 * 两个都关才退订。主管收件箱消息本身还没有独立触发，只是过滤现有 Web Push。
 *
 * ## 为什么还要探测真实订阅状态
 *
 * 曾经只在挂载时读 prefs：若本地旧开关留下 enabled=1（或订阅被系统清掉 /
 * 权限被收回），分类会默认显示「开启」，再点「开启」又因为 prefs 已经是
 * true 直接 return —— 表现就是按钮点不动、其实根本没有订阅。现在：
 * - 挂载和回到前台时探测 `Notification.permission` + `pushManager.getSubscription()`；
 * - 显示状态 = 用户类别偏好 && 真实已订阅；点「开启」总会尝试修复订阅；
 * - 写入失败/卡住不再阻止界面更新（savePushCategories 永不 reject）；
 * - 处理中禁用按钮并在状态行显示「…开启中」，点击必有反馈。
 */
import { useEffect, useState } from 'react';
import { toast } from 'sonner';
import { useClient } from '@/app/runtime.ts';
import { Chip } from '@/components/shell/StatusDot.tsx';
import {
  disablePush,
  enablePush,
  loadPushCategories,
  probePushState,
  pushSupportState,
  savePushCategories,
  type PushActualState,
  type PushCategoryPrefs,
} from '@/lib/push.ts';

function CategoryRow({
  label,
  description,
  on,
  busy,
  testId,
  onChange,
}: {
  label: string;
  description: string;
  on: boolean;
  busy: boolean;
  testId: string;
  onChange: (next: boolean) => void;
}): React.JSX.Element {
  return (
    <div className="flex items-center justify-between gap-3">
      <div className="min-w-0">
        <div className="text-sm">{label}</div>
        <div className="text-text-3 text-xs leading-relaxed">{description}</div>
      </div>
      <div className="flex shrink-0 gap-1.5">
        <Chip data-testid={`${testId}-on`} selected={on} disabled={busy} onClick={() => onChange(true)}>
          开启
        </Chip>
        <Chip data-testid={`${testId}-off`} selected={!on} disabled={busy} onClick={() => onChange(false)}>
          关闭
        </Chip>
      </div>
    </div>
  );
}

function fallbackPermission(): NotificationPermission | 'unsupported' {
  return typeof Notification === 'undefined' ? 'unsupported' : Notification.permission;
}

export function PushNotificationsSetting(): React.JSX.Element {
  const client = useClient();
  const [categories, setCategories] = useState<PushCategoryPrefs | null>(null);
  const [actual, setActual] = useState<PushActualState | null>(null);
  const [pending, setPending] = useState<{ key: keyof PushCategoryPrefs; enabled: boolean } | null>(null);
  const busy = pending !== null;

  useEffect(() => {
    let alive = true;
    void loadPushCategories()
      .then((prefs) => {
        if (alive) setCategories(prefs);
      })
      .catch(() => {
        if (alive) setCategories({ sessions: false, supervisor: false });
      });
    const refreshActual = (): void => {
      void probePushState()
        .then((state) => {
          if (alive) setActual(state);
        })
        .catch(() => {
          if (alive) setActual({ supported: false, permission: fallbackPermission(), subscribed: false });
        });
    };
    refreshActual();
    // 用户去系统设置改完通知权限回来后重新探测
    const onVisibility = (): void => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') refreshActual();
    };
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility);
    return () => {
      alive = false;
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility);
    };
  }, []);

  useEffect(() => {
    if (!client) return;
    // 服务端回执失败（未启用等）弹出来；成功则收掉等待态
    return client.on('pushSubscribed', (ok, error) => {
      if (!ok) toast.error(error || '服务端未接受订阅');
    });
  }, [client]);

  // push.config 后到时（设置页先打开、连接才建好），刷新「服务端是否启用推送」的判定
  const [, setPushVapid] = useState(0);
  useEffect(() => {
    if (!client) return;
    return client.on('pushConfig', () => setPushVapid((n) => n + 1));
  }, [client]);

  const supportState = pushSupportState();
  const supported = supportState === 'ok';
  const serverReady = supported && (client?.pushVapidKey ?? null) !== null;
  const permission = actual !== null ? actual.permission : fallbackPermission();
  const active = actual !== null && actual.permission === 'granted' && actual.subscribed;

  const setCategory = async (key: keyof PushCategoryPrefs, enabled: boolean): Promise<void> => {
    if (busy || categories === null) return;
    const label = key === 'supervisor' ? '主管通知' : '会话通知';
    // 「开启」不能只看本地 prefs：订阅丢了 / 权限被收回时要真的重跑 enablePush
    if (enabled && active && categories[key]) {
      toast.success(`${label}已开启`);
      return;
    }
    if (!enabled && !categories[key]) return;
    setPending({ key, enabled });
    try {
      if (enabled) {
        const res = await enablePush(client);
        if (!res.ok) {
          toast.error(res.error);
          try {
            setActual(await probePushState());
          } catch {
            // 保持旧状态
          }
          return;
        }
        setActual({ supported: true, permission: 'granted', subscribed: true });
        const next: PushCategoryPrefs = { ...categories, [key]: true };
        // 先更新界面：存储慢/被 Safari 断开也不能让按钮看起来「没反应」
        setCategories(next);
        await savePushCategories(next);
        toast.success(`已开启${label}`);
        return;
      }
      const next: PushCategoryPrefs = { ...categories, [key]: false };
      setCategories(next);
      await savePushCategories(next);
      // 只有两个类别都关才退订；只关一类时保留订阅，让另一个类别继续收
      if (!next.sessions && !next.supervisor) {
        await disablePush(client);
        setActual((prev) => ({
          supported: prev?.supported ?? true,
          permission: prev?.permission ?? fallbackPermission(),
          subscribed: false,
        }));
        toast.success('已关闭全部通知');
      } else {
        toast.success(`已关闭${label}`);
      }
    } catch (err) {
      toast.error(`通知设置保存失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setPending(null);
    }
  };

  return (
    <section className="flex flex-col gap-2" data-testid="push-setting">
      <h2 className="font-medium">通知</h2>
      <p className="text-text-3 text-xs leading-relaxed">
        任务跑完、等你确认或报错时推系统通知，点通知直达会话。仅在 trine 没在前台连着时推送。
        系统通知权限是总闸；两个类别都关才会退订，只关会话时保留订阅。
        iOS 需 16.4+ 并从 Safari「添加到主屏幕」安装。
      </p>
      <p className="text-text-3 text-xs leading-relaxed" data-testid="push-supervisor-note">
        说明：主管通知是按主管会话过滤现有 Web Push；主管收件箱消息本身还没有独立触发，后续再做。
      </p>
      {!supported ? (
        <p className="text-text-3 text-xs" data-testid="push-unsupported">
          {supportState === 'ios-not-installed'
            ? 'iOS 需 16.4+，并在 Safari「添加到主屏幕」后从主屏幕打开再开启通知。'
            : '此设备/浏览器不支持推送。'}
        </p>
      ) : !serverReady ? (
        <p className="text-text-3 text-xs">服务端未启用推送（连接后仍显示这条=服务端版本过旧）。</p>
      ) : categories === null || actual === null ? (
        <p className="text-text-3 text-xs">加载通知设置…</p>
      ) : (
        <div className="flex flex-col gap-3">
          <CategoryRow
            label="会话通知"
            description="其他会话：跑完 / 等你确认 / 报错"
            on={categories.sessions && active}
            busy={busy}
            testId="push-category-sessions"
            onChange={(next) => void setCategory('sessions', next)}
          />
          <CategoryRow
            label="主管通知"
            description="主管会话的新消息（点击打开助手）"
            on={categories.supervisor && active}
            busy={busy}
            testId="push-category-supervisor"
            onChange={(next) => void setCategory('supervisor', next)}
          />
          <p className="text-text-3 text-[11px]" data-testid="push-status" aria-live="polite">
            系统通知权限：
            {permission === 'granted'
              ? '已授予'
              : permission === 'denied'
                ? '已拒绝（需在系统设置里打开）'
                : '未授予，首次开启时会询问'}
            {permission === 'granted' && !actual.subscribed ? ' · 尚未订阅，点「开启」恢复' : ''}
            {pending !== null
              ? ` · ${pending.key === 'supervisor' ? '主管通知' : '会话通知'}${pending.enabled ? '开启中' : '关闭中'}…`
              : ''}
          </p>
        </div>
      )}
    </section>
  );
}
