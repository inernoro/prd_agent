import { useState } from 'react';
import { Button } from '@/components/design/Button';
import { toast } from '@/lib/toast';
import type { McpClientDto } from '@/services/contracts/mcpConsole';
import { changeVoiceWriteGrant } from '@/services/real/mcpConsole';
import { copyToClipboard } from './clipboard';

export function VoiceWriteGrant({ client, onChanged, disabled }: {
  client: McpClientDto;
  onChanged: () => void | Promise<void>;
  disabled: boolean;
}) {
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [confirmRevoke, setConfirmRevoke] = useState(false);
  const grant = client.voiceGrant;
  if (!client.isActive || (!grant && !client.canGrantVoice)) return null;

  const binding = grant ? `${client.keyId}.${grant.id}` : '';
  const valid = /^mq1\.[A-Za-z0-9_-]{87}$/.test(code);
  async function change() {
    if (busy || (grant ? !confirmRevoke : !valid || disabled)) return;
    setBusy(true);
    try {
      const res = await changeVoiceWriteGrant(client, grant ? { revokeId: grant.id } : { deviceCode: code });
      if (!res.success) {
        toast.error('独立授权未更新', res.error?.message);
      } else {
        setCode('');
        setConfirmRevoke(false);
        toast.success(grant ? '已撤销独立授权' : '已授权此设备，每日上限仍为 200 次');
      }
      await onChanged();
    } catch {
      toast.error('暂时无法确认授权结果', '请刷新后查看放行记录。');
    } finally {
      setBusy(false);
    }
  }

  return <details className="text-xs leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
    <summary className="cursor-pointer font-medium" style={{ color: 'var(--text-primary)' }}>
      独立额度授权 · {grant ? `已授权 ${grant.id.slice(0, 8)}` : '未开启'}
    </summary>
    <div className="mt-2 flex flex-col items-start gap-2">
      <p>设备可将「{client.name}」当天的写入上限从 200 次调到 500 次，到下一个北京时间 08:00 恢复。此客户端的所有写入共用次数，配音字数不变。</p>
      {grant ? <>
        <p>授权{grant.expiresAt ? `有效至 ${new Date(grant.expiresAt).toLocaleString('zh-CN')}` : '有效至撤销'}。修改基础写入上限、开启只读或移除配音权限会解除授权。</p>
        <code className="break-all select-all">{binding}</code>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" type="button" onClick={async () => {
            if (await copyToClipboard(binding)) toast.success('已复制绑定编号');
            else toast.error('请选中上方绑定编号手动复制');
          }}>复制绑定编号</Button>
          {!confirmRevoke && <Button size="sm" variant="ghost" type="button" onClick={() => setConfirmRevoke(true)}>撤销独立授权</Button>}
        </div>
        {confirmRevoke && <>
          <p>撤销后，这台设备发起的放行会立即结束。保留已用次数和放行记录。</p>
          <div className="flex gap-2">
            <Button size="sm" type="button" disabled={busy} onClick={() => void change()}>确认撤销授权</Button>
            <Button size="sm" type="button" variant="ghost" disabled={busy} onClick={() => setConfirmRevoke(false)}>取消</Button>
          </div>
        </>}
      </> : <>
        <p>仅粘贴自己在受信设备上运行 <code>map-voice-quota prepare</code> 生成的公钥。授权后设备能独立放行，请勿使用他人发来的公钥。</p>
        <input aria-label="设备公钥" value={code} autoComplete="off" spellCheck={false} maxLength={120}
          placeholder="mq1. 开头的设备公钥" disabled={busy || disabled}
          className="h-8 w-full rounded-md px-2 font-mono" style={{ background: 'var(--bg-secondary)' }}
          onChange={e => setCode(e.target.value.trim())} />
        {disabled && <p>请先保存客户端设置，再登记设备。</p>}
        {code && !valid && <p>公钥格式有误，请粘贴完整的设备公钥。</p>}
        <Button size="sm" type="button" disabled={busy || disabled || !valid} onClick={() => void change()}>授权此设备</Button>
      </>}
    </div>
  </details>;
}
