import { createContext } from 'react';

// Chat whose browser opens a web link, where it differs from the surrounding ChatContext
// (an editor tile of a split chat renders under the primary chat's provider).
export const BrowserLinkTargetContext = createContext<{
  chatId: string | undefined;
  sandboxId: string | undefined;
} | null>(null);
