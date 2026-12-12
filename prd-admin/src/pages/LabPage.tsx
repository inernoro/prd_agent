import LlmLabTab from '@/pages/lab-llm/LlmLabTab';
import ArenaConfigTab from '@/pages/lab-arena/ArenaConfigTab';
import { useSearchParams } from 'react-router-dom';

/** 竞技场已从导航隐藏，它的配置页只保留 ?tab=arena 这条旧链接。 */
export default function LabPage() {
  const [searchParams] = useSearchParams();
  return searchParams.get('tab') === 'arena' ? <ArenaConfigTab /> : <LlmLabTab />;
}
