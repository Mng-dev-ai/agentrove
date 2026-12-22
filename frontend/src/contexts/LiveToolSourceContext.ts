import { createContext } from 'react';

export interface LiveToolSource {
  chatId: string;
  messageId: string;
}

export const LiveToolSourceContext = createContext<LiveToolSource | null>(null);
