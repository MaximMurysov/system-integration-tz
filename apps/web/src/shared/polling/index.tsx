import { createContext, useContext, useMemo, useState } from 'react';
import type { ReactNode } from 'react';

export const LIST_POLL_MS = 5000;
export const ACTIVE_CARD_POLL_MS = 3000;
export const TERMINAL_CARD_POLL_MS = 10_000;
export const EMULATOR_POLL_MS = 5000;

interface PollingContextValue {
  enabled: boolean;
  setEnabled: (next: boolean) => void;
  intervalFor: (ms: number) => number | false;
}

const defaultPolling: PollingContextValue = {
  enabled: false,
  setEnabled: () => undefined,
  intervalFor: () => false,
};

const PollingContext = createContext<PollingContextValue>(defaultPolling);

export function PollingProvider({
  initialEnabled = true,
  children,
}: {
  initialEnabled?: boolean;
  children: ReactNode;
}) {
  const [enabled, setEnabled] = useState(initialEnabled);
  const value = useMemo<PollingContextValue>(
    () => ({
      enabled,
      setEnabled,
      intervalFor: (ms: number) => (enabled ? ms : false),
    }),
    [enabled],
  );
  return (
    <PollingContext.Provider value={value}>{children}</PollingContext.Provider>
  );
}

export function usePolling(): PollingContextValue {
  return useContext(PollingContext);
}
