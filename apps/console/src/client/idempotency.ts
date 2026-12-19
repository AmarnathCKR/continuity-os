import { useCallback, useRef } from "react";

/**
 * One idempotency key per intended change. Retrying the same submission sends the same key, so the
 * API performs it once even if an earlier attempt succeeded unseen. Call `reset` after success or
 * when the user changes the input, which makes it a different change.
 */
export function useIdempotencyKey(): { key: () => string; reset: () => void } {
  const current = useRef<string | null>(null);
  const key = useCallback(() => {
    current.current ??= crypto.randomUUID();
    return current.current;
  }, []);
  const reset = useCallback(() => {
    current.current = null;
  }, []);
  return { key, reset };
}
