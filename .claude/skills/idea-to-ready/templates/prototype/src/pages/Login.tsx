import { useNavigate } from 'react-router-dom';

// 模板自带的登录页：原型阶段不校验账号，点登录直接进首页。
export default function Login() {
  const navigate = useNavigate();
  return (
    <div className="mx-auto mt-16 max-w-sm space-y-4">
      <h1 className="text-xl font-semibold">登录</h1>
      <input className="w-full rounded-md border border-zinc-300 bg-transparent px-3 py-2 dark:border-zinc-700" placeholder="账号" />
      <input className="w-full rounded-md border border-zinc-300 bg-transparent px-3 py-2 dark:border-zinc-700" placeholder="密码" type="password" />
      <button className="w-full rounded-md bg-zinc-900 py-2 text-white dark:bg-zinc-100 dark:text-zinc-900" onClick={() => navigate('/home')}>
        登录
      </button>
    </div>
  );
}
