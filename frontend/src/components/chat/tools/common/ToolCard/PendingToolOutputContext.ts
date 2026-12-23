import { createContext } from 'react';

export interface PendingToolOutput {
  status: 'idle' | 'loading' | 'loaded' | 'failed' | 'empty';
  load: () => void;
}

// Set for a card whose output was left out of the live turn; null for every other card.
export const PendingToolOutputContext = createContext<PendingToolOutput | null>(null);
