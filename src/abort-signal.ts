/**
 * Combine abort signals into one that aborts when any input aborts.
 *
 * Uses native `AbortSignal.any` (Node >= 20.3, modern browsers) and otherwise falls back to a listener-based
 * controller so Node 20.0-20.2 (which advertise `engines.node >=20`) keep working. The fallback detaches every
 * source listener as soon as the combined signal aborts and only weakly references the controller from the
 * sources, so a discarded combination never keeps a long-lived request signal's listeners pinned.
 */
export function anyAbortSignal(signals: readonly AbortSignal[]): AbortSignal {
  const native = (AbortSignal as { any?: (signals: AbortSignal[]) => AbortSignal }).any;
  if (typeof native === 'function') return native.call(AbortSignal, [...signals]);

  const aborted = signals.find(signal => signal.aborted);
  const controller = new AbortController();
  if (aborted) { controller.abort(aborted.reason); return controller.signal; }
  if (signals.length === 1) return signals[0]!;

  const ref = new WeakRef(controller);
  const listeners: Array<[AbortSignal, () => void]> = [];
  const detach = () => { for (const [signal, listener] of listeners.splice(0)) signal.removeEventListener('abort', listener); };
  for (const signal of signals) {
    const listener = () => {
      detach();
      ref.deref()?.abort(signal.reason);
    };
    listeners.push([signal, listener]);
    signal.addEventListener('abort', listener, { once: true });
  }
  return controller.signal;
}
