import { Link } from 'react-router-dom';
import Empty from '../components/Empty';
import { routes } from '../routes';

// 模板自带的首页：列出已注册的业务页，作为走通本版那件事的起点。
export default function Home() {
  const pages = routes.filter((r) => r.job !== null);
  if (pages.length === 0) {
    return <Empty title="还没有业务页面" hint="先在 idea/03-pages.md 登记页面，再在 src/routes.ts 注册" />;
  }
  return (
    <ul className="grid gap-3 sm:grid-cols-2">
      {pages.map((r) => (
        <li key={r.path}>
          <Link to={r.path} className="block rounded-lg border border-zinc-200 p-4 hover:bg-zinc-50 dark:border-zinc-800 dark:hover:bg-zinc-900">
            <span className="font-medium">{r.title}</span>
            <span className="ml-2 text-sm text-zinc-500">{r.job}</span>
          </Link>
        </li>
      ))}
    </ul>
  );
}
