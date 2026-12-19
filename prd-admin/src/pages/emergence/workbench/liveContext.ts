import { createContext } from 'react';
import type { LiveSummary } from '@/services/real/emergenceLive';

export const LiveContext = createContext<{
  rooms: LiveSummary[];
  start: (nodeId: string) => void;
  open: (id: string) => void;
} | null>(null);
