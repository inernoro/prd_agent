import { useCallback, useEffect, useState } from 'react';
import { Dialog } from '@/components/ui/Dialog';
import { listAgentApiKeys } from '@/services';
import type { AgentApiKeyDto } from '@/services/contracts/agentApiKeys';
import { KeysListTab } from '../marketplace/skillOpenApi/KeysListTab';
import { GuideTab } from '../marketplace/skillOpenApi/GuideTab';

export function CredentialDialog({ onClose, onChanged }: { onClose: () => void; onChanged: () => void }) {
  const [keys, setKeys] = useState<AgentApiKeyDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);
  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const res = await listAgentApiKeys();
      setFailed(!res.success);
      if (res.success) setKeys(res.data?.items ?? []);
    } catch { setFailed(true); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { void refresh(); }, [refresh]);

  return <Dialog open onOpenChange={open => !open && onClose()} title="凭证管理与续期" maxWidth={700} content={
    <div className="flex max-h-[68vh] flex-col gap-4 overflow-y-auto">
      {failed ? <button className="mcp-button" onClick={refresh}>加载失败，重试</button>
        : <KeysListTab keys={keys} loading={loading} onRefresh={async () => { onChanged(); await refresh(); }} />}
      <details><summary className="cursor-pointer text-sm text-token-secondary">海鲜市场 API 调用示例</summary><GuideTab /></details>
    </div>
  } />;
}
