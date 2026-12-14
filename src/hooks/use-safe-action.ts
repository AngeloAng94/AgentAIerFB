import { useCallback, useRef, useState } from "react";
import { toast } from "sonner";

/**
 * The smallest reusable safe-action mechanism for destructive/async UI actions.
 *
 * One place that guarantees the four things every action button must do:
 *   • run at most once at a time (double-submit protection, `busy` for disabled
 *     state and spinners);
 *   • await the mutation/action before resolving;
 *   • catch every failure and surface it (state + toast) — never swallowed;
 *   • report success visibly.
 *
 * Usage:
 *   const { run, busy, error } = useSafeAction();
 *   const result = await run(() => removeAgent({ agentId }), { successMessage: "Deleted" });
 *   if (result.ok) navigate("/dashboard");
 */

export type SafeActionResult<T> = { ok: true; value: T } | { ok: false; error: string };

export interface SafeActionOptions {
  /** Shown as a success toast when the action resolves. */
  successMessage?: string;
  /** Skip the error toast (the caller renders the error itself). */
  silentError?: boolean;
  /** Suppress the success toast (e.g. when the UI already changed). */
  silentSuccess?: boolean;
}

export interface SafeAction {
  run: <T>(action: () => Promise<T>, options?: SafeActionOptions) => Promise<SafeActionResult<T>>;
  busy: boolean;
  error: string | null;
  clearError: () => void;
}

export function useSafeAction(): SafeAction {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A ref (not state) so a synchronous rapid double click is still rejected.
  const inFlight = useRef(false);

  const clearError = useCallback(() => setError(null), []);

  const run = useCallback(
    async <T>(
      action: () => Promise<T>,
      options?: SafeActionOptions,
    ): Promise<SafeActionResult<T>> => {
      // Re-entrancy guard: a second click while the first is in flight is a
      // no-op instead of a second mutation.
      if (inFlight.current) return { ok: false, error: "A request is already in progress." };
      inFlight.current = true;
      setBusy(true);
      setError(null);
      try {
        const value = await action();
        if (options?.successMessage && !options?.silentSuccess) {
          toast.success(options.successMessage);
        }
        return { ok: true, value };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        setError(message);
        if (!options?.silentError) toast.error(message);
        return { ok: false, error: message };
      } finally {
        inFlight.current = false;
        setBusy(false);
      }
    },
    [],
  );

  return { run, busy, error, clearError };
}
