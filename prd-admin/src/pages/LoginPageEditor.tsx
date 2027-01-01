import { useState } from 'react';
import { ArrowDown, ArrowUp } from 'lucide-react';
import { Button } from '@/components/design/Button';
import type { LoginMethod } from '@/services/contracts/auth';
import type { LoginPageUpdate, MiduoSsoConfig } from '@/services/contracts/adminUsers';

type Props = {
  config: MiduoSsoConfig;
  saving: boolean;
  onSave: (update: LoginPageUpdate) => void;
};

export function LoginPageEditor({ config, saving, onSave }: Props) {
  const names: Record<LoginMethod, string> = {
    'miduo-planet': config.label,
    google: 'Google 登录',
    passkey: '通行密钥',
    cds: 'CDS 一键登录',
  };
  const page = config.loginPage;
  const [title, setTitle] = useState(page?.title ?? '');
  const [notice, setNotice] = useState(page?.notice ?? '');
  const [labels, setLabels] = useState(page?.methodLabels ?? {});
  // A temporary outage must not become a permanent opt-out when only editing the notice.
  const catalog = Object.keys(names) as LoginMethod[];
  const [order, setOrder] = useState(page?.methodOrder ?? catalog);
  const [password, setPassword] = useState(!config.passwordLoginDisabled);
  const inactive = catalog.filter(id => !order.includes(id));
  const primary = order.find(id => config.availableMethods.includes(id));
  const canVerify = password || (order.includes('miduo-planet') && config.availableMethods.includes('miduo-planet'));
  const move = (index: number, change: number) => {
    const next = [...order];
    const target = index + change;
    [next[index], next[target]] = [next[target], next[index]];
    setOrder(next);
  };
  const save = () => {
    const methodLabels = Object.fromEntries(Object.entries(labels)
      .map(([key, label]) => [key, label.trim()]).filter(([, label]) => label));
    onSave({ page: { title: title.trim(), notice: notice.trim(), methodOrder: order, methodLabels }, passwordLoginDisabled: !password });
  };
  const field = 'block w-full rounded-lg px-3 py-2 text-sm bg-token-input border border-token-default text-token-primary';
  return (
    <fieldset disabled={saving} className="min-w-0 space-y-4 text-sm text-token-primary accent-[var(--accent-primary-solid)]">
      <div className="break-all text-xs text-token-secondary">仅用于当前部署 · {config.deployment}</div>
      <label className="grid gap-1.5">
        <span className="font-semibold">登录页标题</span>
        <input className={field} value={title} maxLength={48} placeholder="登录 MAP" onChange={event => setTitle(event.target.value)} />
      </label>
      <label className="grid gap-1.5">
        <span className="font-semibold">登录提示</span>
        <textarea className={field} rows={2} value={notice} maxLength={200} placeholder="显示在标题下方，留空使用默认说明"
          onChange={event => setNotice(event.target.value)} />
      </label>
      <div className="space-y-2">
        <h3 className="font-semibold">登录方式与顺序</h3>
        <p className="text-xs leading-5 text-token-secondary">勾选后可改名和排序。首个可用入口会突出显示，未接入或设备不支持的入口会跳过。</p>
        <ul className="divide-y divide-token-subtle rounded-xl border border-token-default">
          {[...order, ...inactive].map((id, index) => {
            const active = order.includes(id);
            const ready = config.availableMethods.includes(id);
            const name = names[id];
            return (
              <li key={id} className="flex flex-wrap items-center gap-2 px-3 py-2">
                <label className="flex min-h-8 flex-1 items-center gap-2 sm:flex-none sm:w-36">
                  <input type="checkbox" checked={active} aria-label={`启用${name}`}
                    onChange={() => setOrder(active ? order.filter(item => item !== id) : [...order, id])} />
                  <span className="break-all">{name}</span>
                </label>
                {!ready ? <span className="text-xs text-token-muted">暂不可用</span>
                  : id === primary && <span className="text-xs font-semibold text-token-secondary">首选</span>}
                {active && <>
                  <input className={`${field} order-last sm:order-none sm:ml-auto sm:max-w-56 sm:flex-1 sm:min-w-0`}
                    aria-label={`${name}入口名称`} placeholder={name} maxLength={20} value={labels[id] ?? ''}
                    onChange={event => setLabels({ ...labels, [id]: event.target.value })} />
                  <div className="flex gap-1">
                    <Button variant="ghost" size="sm" className="w-8 px-0" aria-label={`上移${name}`}
                      disabled={index === 0} onClick={() => move(index, -1)}><ArrowUp size={15} /></Button>
                    <Button variant="ghost" size="sm" className="w-8 px-0" aria-label={`下移${name}`}
                      disabled={index === order.length - 1} onClick={() => move(index, 1)}><ArrowDown size={15} /></Button>
                  </div>
                </>}
              </li>
            );
          })}
        </ul>
      </div>
      <label className="flex items-start gap-2">
        <input className="mt-1" type="checkbox" checked={password} onChange={event => setPassword(event.target.checked)} />
        <span>允许常规密码登录
          <span className="mt-1 block text-xs leading-5 text-token-secondary">
            关闭后，此部署的用户需用其他方式登录。企业应急登录仍按原有条件和次数限制执行。
          </span>
        </span>
      </label>
      {config.passwordLoginBreakGlassEnabled && <p role="status">当前部署已临时开放密码登录，临时开关关闭后此设置生效。</p>}
      {!canVerify && (
        <p role="alert">请至少保留一种可重新验证身份的方式，启用已接入的企业登录或常规密码登录。</p>
      )}
      <div className="flex justify-end">
        <Button variant="primary" disabled={saving || !canVerify} onClick={save}>
          {saving ? '正在保存…' : '保存登录页'}
        </Button>
      </div>
    </fieldset>
  );
}
