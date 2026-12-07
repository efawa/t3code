import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";

interface IdleCallbackGlobal {
  readonly requestIdleCallback?: (
    callback: () => void,
    options?: { readonly timeout: number },
  ) => number;
  readonly cancelIdleCallback?: (handle: number) => void;
  readonly document?: unknown;
}

// Wait for browser idle before running cache encoding so persistence stays off scroll and input frames.
const waitForHostIdle = Effect.callback<void>((resume) => {
  const host = globalThis as IdleCallbackGlobal;
  if (typeof host.requestIdleCallback !== "function" || host.document === undefined) {
    resume(Effect.void);
    return;
  }
  const handle = host.requestIdleCallback(() => resume(Effect.void), { timeout: 250 });
  return Effect.sync(() => {
    host.cancelIdleCallback?.(handle);
  });
});

// Do not debounce upstream: its consumer can retain an older snapshot during a save.
export const runCachePersistence = Effect.fn("runCachePersistence")(function* <A, E, R>(
  queue: Queue.Queue<A>,
  persist: (value: A) => Effect.Effect<void, E, R>,
  options?: {
    readonly shouldSkip?: (value: A) => Effect.Effect<boolean>;
  },
) {
  const persistLatest = Effect.fn("persistLatest")(function* (initial: A) {
    yield* waitForHostIdle;
    const latest = Option.getOrElse(yield* Queue.poll(queue), () => initial);
    const skip = options?.shouldSkip !== undefined ? yield* options.shouldSkip(latest) : false;
    if (skip) return false;
    yield* persist(latest);
    return true;
  });
  let next: Option.Option<A> = Option.some(yield* Queue.take(queue));
  yield* Effect.sleep("500 millis");
  while (true) {
    let persisted = false;
    if (Option.isSome(next)) {
      const { value } = next;
      // Release the reference before awaiting persistence and cooldown sleep.
      next = Option.none();
      persisted = yield* persistLatest(value);
    }
    if (persisted) {
      yield* Effect.sleep("10 seconds");
    }
    next = Option.some(yield* Queue.take(queue));
  }
});
