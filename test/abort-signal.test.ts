import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { anyAbortSignal } from '../src/abort-signal.js';

const original = (AbortSignal as { any?: unknown }).any;
const withoutNativeAny = () => Object.defineProperty(AbortSignal, 'any', { value: undefined, configurable: true, writable: true });
afterEach(() => { Object.defineProperty(AbortSignal, 'any', { value: original, configurable: true, writable: true }); vi.restoreAllMocks(); });

describe('anyAbortSignal', () => {
  it('delegates to native AbortSignal.any when available', () => {
    const spy = vi.fn((signals: AbortSignal[]) => { void signals; return new AbortController().signal; });
    Object.defineProperty(AbortSignal, 'any', { value: spy, configurable: true, writable: true });
    const a = new AbortController();
    const b = new AbortController();
    anyAbortSignal([a.signal, b.signal]);
    expect(spy).toHaveBeenCalledWith([a.signal, b.signal]);
  });

  it('falls back on Node 20.0-20.2 (no AbortSignal.any): aborts with the first source reason and detaches listeners', () => {
    withoutNativeAny();
    expect((AbortSignal as { any?: unknown }).any).toBeUndefined();
    const a = new AbortController();
    const b = new AbortController();
    const removeA = vi.spyOn(a.signal, 'removeEventListener');
    const removeB = vi.spyOn(b.signal, 'removeEventListener');
    const combined = anyAbortSignal([a.signal, b.signal]);
    expect(combined.aborted).toBe(false);
    const onAbort = vi.fn();
    combined.addEventListener('abort', onAbort);
    const reason = new Error('caller cancelled');
    b.abort(reason);
    expect(combined.aborted).toBe(true);
    expect(combined.reason).toBe(reason);
    expect(onAbort).toHaveBeenCalledTimes(1);
    // Both source listeners are removed once the combination aborts, so the surviving source holds nothing.
    expect(removeA).toHaveBeenCalledWith('abort', expect.any(Function));
    expect(removeB).toHaveBeenCalledWith('abort', expect.any(Function));
    a.abort(new Error('late'));
    expect(combined.reason).toBe(reason);
    expect(onAbort).toHaveBeenCalledTimes(1);
  });

  it('fallback returns an already-aborted signal when any source is aborted and handles timeout signals', async () => {
    withoutNativeAny();
    const done = new AbortController();
    done.abort(new Error('already'));
    const pre = anyAbortSignal([new AbortController().signal, done.signal]);
    expect(pre.aborted).toBe(true);
    expect((pre.reason as Error).message).toBe('already');

    const live = new AbortController();
    const timed = anyAbortSignal([live.signal, AbortSignal.timeout(10)]);
    await new Promise(resolve => timed.addEventListener('abort', resolve, { once: true }));
    expect((timed.reason as Error).name).toBe('TimeoutError');
  });

  it('fallback keeps the combined signal live across garbage collection', async () => {
    withoutNativeAny();
    setFlagsFromString('--expose-gc');
    const gc = (globalThis as { gc?: () => void }).gc ?? (runInNewContext('gc') as () => void);
    const source = new AbortController();
    const other = new AbortController();
    const combined = anyAbortSignal([source.signal, other.signal]);
    for (let i = 0; i < 5; i++) { gc(); await new Promise(resolve => setTimeout(resolve, 5)); }
    source.abort(new Error('cancelled after gc'));
    expect(combined.aborted).toBe(true);
    expect((combined.reason as Error).message).toBe('cancelled after gc');
  });
});
