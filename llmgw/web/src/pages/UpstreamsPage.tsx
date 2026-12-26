// 上游：一个入口，统一 A3 页头与分段页签（供应方 / 上游模型 / 转接上游 / 模型名录 / 生图契约）。
// 旧地址不留死链：/exchanges 仍然可达，自动选中「转接上游」并保住页内锚点（#image-layering）。
import { useLocation, useSearchParams } from 'react-router-dom';
import { PlatformsPage } from '@/pages/PlatformsPage';
import { ExchangesPage } from '@/pages/ExchangesPage';
import { UpstreamProxyProvider } from '@/components/UpstreamProxySettings';

type UpstreamView = 'provider' | 'exchange' | 'catalog' | 'imagegen';

const VIEWS: Array<{ key: UpstreamView; label: string }> = [
  { key: 'provider', label: '供应方' },
  { key: 'exchange', label: '转接上游' },
  { key: 'catalog', label: '模型名录' },
  { key: 'imagegen', label: '生图契约' },
];

export function UpstreamsPage() {
  const [params] = useSearchParams();
  const location = useLocation();
  const fromExchangeRoute = location.pathname.endsWith('/exchanges');
  const rawView = params.get('view');
  const legacyKind = params.get('kind');
  const view: UpstreamView = VIEWS.some((item) => item.key === rawView)
    ? (rawView as UpstreamView)
    : legacyKind === 'exchange' || (legacyKind === null && fromExchangeRoute)
      ? 'exchange'
      : 'provider';

  return (
    <UpstreamProxyProvider>
      {view === 'exchange' ? <ExchangesPage /> : <PlatformsPage section={view} />}
    </UpstreamProxyProvider>
  );
}
