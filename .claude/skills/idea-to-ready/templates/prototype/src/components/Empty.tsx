import { Inbox } from 'lucide-react';

// 空状态：列表没有数据时用它，写清「为什么空」和「下一步做什么」。
export default function Empty({ title, hint }: { title: string; hint?: string }) {
  return (
    <div className="flex flex-col items-center gap-2 rounded-lg border border-dashed border-zinc-300 py-12 text-center dark:border-zinc-700">
      <Inbox className="size-8 text-zinc-400" aria-hidden />
      <p className="font-medium">{title}</p>
      {hint && <p className="text-sm text-zinc-500">{hint}</p>}
    </div>
  );
}
