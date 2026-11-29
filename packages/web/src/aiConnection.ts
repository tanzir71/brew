/** The browser host supplies its gesture-bound native-model operation. */
export const aiConnection: {
  prepare?: (signal: AbortSignal, progress: (fraction: number) => void) => Promise<void>;
} = {};
