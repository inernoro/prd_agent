import { Link } from 'react-router-dom';

// 模板自带的出错页。
export default function NotFound() {
  return (
    <div className="py-16 text-center">
      <p className="text-lg font-medium">这个页面不存在</p>
      <Link to="/home" className="mt-4 inline-block text-sm underline">回到首页</Link>
    </div>
  );
}
