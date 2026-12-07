// @effect-diagnostics nodeBuiltinImport:off - parent watches need native filename filtering and path resolution.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { resolveSymlinkTarget } from "@t3tools/shared/symlink";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

/** Buffer parent events before opening the child watch so a replacement cannot strand it. */
export const watchDirectoryReplacements = <R>(
  watchParent: (ready: Deferred.Deferred<void>) => Stream.Stream<unknown, unknown>,
  watchChild: Stream.Stream<void, never, R>,
) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const ready = yield* Deferred.make<void>();
      const replacements = yield* watchParent(ready).pipe(
        Stream.ignoreCause({ log: true }),
        Stream.ensuring(Deferred.succeed(ready, undefined)),
        Stream.toQueue({ capacity: 1, strategy: "sliding" }),
      );
      yield* Deferred.await(ready);

      return Stream.make(watchChild).pipe(
        Stream.concat(Stream.fromQueue(replacements).pipe(Stream.as(watchChild))),
        Stream.switchMap((events) => events),
      );
    }),
  );

/** Watch the parent for changes to the entry at `path`, which a watch on `path` itself misses. */
export const watchDirectoryEntry = (
  path: string,
  ready: Deferred.Deferred<void>,
  onError?: () => void,
) => {
  const directory = NodePath.dirname(path);
  const name = NodePath.basename(path);
  const watchError = (cause: unknown) => {
    onError?.();
    return PlatformError.systemError({
      _tag: "Unknown",
      module: "FileSystem",
      method: "watch",
      pathOrDescriptor: directory,
      cause,
    });
  };
  const identity = () => {
    try {
      const info = NodeFS.statSync(path, { bigint: true });
      return `${info.dev}:${info.ino}:${info.birthtimeNs}`;
    } catch {
      return null;
    }
  };
  // Filter in the native callback to avoid queueing and statting unrelated entries.
  return Stream.callback<void, PlatformError.PlatformError>(
    (events) =>
      Effect.acquireRelease(
        Effect.try({
          try: () => {
            let watched = identity();
            const watcher = NodeFS.watch(directory, (event, filename) => {
              if (filename !== name && filename !== null) return;
              // Windows reports "change" for a folder whenever something inside it is written.
              const current = identity();
              const replaced = current !== watched;
              watched = current;
              if (replaced || event === "rename" || filename === null) {
                Queue.offerUnsafe(events, undefined);
              }
            });
            watcher.on("error", (error) =>
              Queue.failCauseUnsafe(events, Cause.fail(watchError(error))),
            );
            watcher.on("close", () => Queue.endUnsafe(events));
            return watcher;
          },
          catch: watchError,
        }),
        (watcher) => Effect.sync(() => watcher.close()),
      ).pipe(Effect.tap(() => Deferred.succeed(ready, undefined))),
    { bufferSize: 1, strategy: "sliding" },
  );
};

// Node's JS realpath can collapse `..` before resolving a symlink in the preceding segment.
const realPath = (entry: string) =>
  Effect.callback<string, NodeJS.ErrnoException>((resume) => {
    NodeFS.realpath.native(entry, (error, resolved) => {
      resume(error ? Effect.fail(error) : Effect.succeed(resolved));
    });
  });

const resolveLinkedPath = Effect.fn("watchDirectoryReplacements.resolveLinkedPath")(function* (
  entry: string,
  link: string,
) {
  const path = yield* Path.Path;
  const resolved = yield* realPath(entry).pipe(Effect.option);
  if (Option.isSome(resolved)) return resolved.value;

  // A dangling link needs a watch on the directory where its target should appear.
  const rawTarget = path.isAbsolute(link) ? link : `${path.dirname(entry)}${path.sep}${link}`;
  const parent = yield* realPath(path.dirname(rawTarget)).pipe(Effect.option);
  if (Option.isNone(parent)) return entry;

  const unresolved = path.join(parent.value, path.basename(rawTarget));
  return yield* resolveSymlinkTarget(unresolved).pipe(Effect.orElseSucceed(() => unresolved));
});

/** Watch replacements of a configured directory and nearby ancestors of its symlink target. */
export const watchDirectoryPath = (
  directory: string,
  watchChild: Stream.Stream<void>,
  consumeMissingObservation: Effect.Effect<boolean>,
  missingObserved?: Queue.Dequeue<void>,
) => {
  const entry = NodePath.resolve(directory);
  let parentWatchFailed = false;
  let wakeProbe: (() => void) | undefined;
  const isSymlinkIdentity = (value: string | null | undefined) =>
    value === "" || (typeof value === "string" && value.startsWith("link:"));

  return watchDirectoryReplacements(
    (ready) =>
      watchDirectoryEntry(entry, ready, () => {
        parentWatchFailed = true;
        wakeProbe?.();
      }),
    Stream.unwrap(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        let childEnded = false;
        const watchContents = Stream.suspend(() => {
          childEnded = false;
          return watchChild.pipe(
            Stream.onEnd(
              Effect.sync(() => {
                childEnded = true;
                wakeProbe?.();
              }),
            ),
          );
        });

        const fileIdentity = (info: FileSystem.File.Info) =>
          `${info.dev}:${info.ino.valueOrUndefined}:${info.birthtime.valueOrUndefined?.getTime()}`;
        // A missing entry probes as null and a link whose target is missing as "".
        const identity = fs.lstat(entry).pipe(
          Effect.flatMap((info) => {
            if (info.type !== "SymbolicLink") return Effect.succeed(`plain:${fileIdentity(info)}`);
            return fs.readLink(entry).pipe(
              Effect.flatMap((link) =>
                fs.stat(entry).pipe(
                  Effect.map((target) => `link:${fileIdentity(target)}:${link}`),
                  Effect.orElseSucceed(() => ""),
                ),
              ),
            );
          }),
          Effect.orElseSucceed(() => null),
        );
        // The identity of the tree the current watches were acquired on.
        let previous: string | null | undefined;
        return watchDirectoryReplacements(
          (ready) =>
            Stream.unwrap(
              Effect.gen(function* () {
                const rebuilds = yield* Queue.sliding<void>(1);
                const wake = yield* Queue.sliding<void>(1);
                const wakeNow = () => {
                  Queue.offerUnsafe(wake, undefined);
                };
                wakeProbe = wakeNow;
                yield* Effect.addFinalizer(() =>
                  Effect.sync(() => {
                    if (wakeProbe === wakeNow) wakeProbe = undefined;
                  }),
                );
                let retryDelay = 1;
                let nextRetryAtMs = 0;
                let pollBackoffSeconds = 1;
                let armingChecked = false;
                let recheckMissing = false;
                if (missingObserved !== undefined) {
                  yield* Effect.forever(
                    Queue.take(missingObserved).pipe(
                      Effect.tap(() =>
                        Effect.sync(() => {
                          recheckMissing = true;
                          wakeNow();
                        }),
                      ),
                    ),
                  ).pipe(Effect.forkScoped);
                }
                const runProbe = Effect.gen(function* () {
                  const nowMs = yield* Clock.currentTimeMillis;
                  const current = yield* identity;
                  // A catalog read can see the path missing even if both probes see the same inode.
                  const sawMissing = Boolean(current) && (yield* consumeMissingObservation);
                  if (Boolean(current)) {
                    recheckMissing = false;
                  }
                  const replaced = previous !== undefined && current !== previous;
                  const firstProbe = previous === undefined;
                  previous = current;

                  if (replaced || sawMissing || !childEnded) {
                    retryDelay = 1;
                    nextRetryAtMs = 0;
                  }
                  const retryDue = childEnded && Boolean(current) && nowMs >= nextRetryAtMs;
                  const shouldRebuild = !firstProbe && (replaced || sawMissing || retryDue);
                  if (shouldRebuild && !replaced && !sawMissing) {
                    // A stable inode can stay unwatchable due to permissions or OS watch limits.
                    nextRetryAtMs = nowMs + retryDelay * 1_000;
                    retryDelay = Math.min(60, retryDelay * 2);
                  }
                  if (shouldRebuild) {
                    yield* Queue.offer(rebuilds, undefined);
                  }
                  return { current, changed: replaced || sawMissing };
                });

                const initial = yield* runProbe;

                yield* Effect.gen(function* () {
                  let current = initial.current;
                  while (true) {
                    const needsRetry = childEnded && Boolean(current);
                    const needsFallbackPoll =
                      parentWatchFailed || isSymlinkIdentity(current) || recheckMissing;
                    if (!armingChecked) {
                      // One post-startup probe catches macOS parent-watch arming races.
                      yield* Queue.take(wake).pipe(Effect.timeoutOption("1 second"));
                      armingChecked = true;
                    } else if (!needsRetry && !needsFallbackPoll) {
                      pollBackoffSeconds = 1;
                      yield* Queue.take(wake);
                    } else if (needsRetry) {
                      const nowMs = yield* Clock.currentTimeMillis;
                      const retryWaitMs = Math.max(0, nextRetryAtMs - nowMs);
                      const fallbackWaitMs = needsFallbackPoll
                        ? pollBackoffSeconds * 1_000
                        : Number.POSITIVE_INFINITY;
                      const waitMs = Math.min(retryWaitMs, fallbackWaitMs);
                      if (waitMs > 0) {
                        yield* Effect.sleep(Duration.millis(waitMs));
                      }
                      if (needsFallbackPoll && fallbackWaitMs <= retryWaitMs) {
                        pollBackoffSeconds = Math.min(60, pollBackoffSeconds * 2);
                      }
                    } else {
                      const woke = yield* Queue.take(wake).pipe(
                        Effect.timeoutOption(Duration.seconds(pollBackoffSeconds)),
                      );
                      if (Option.isSome(woke)) {
                        pollBackoffSeconds = 1;
                      } else {
                        pollBackoffSeconds = Math.min(60, pollBackoffSeconds * 2);
                      }
                    }
                    const next = yield* runProbe;
                    if (next.changed) pollBackoffSeconds = 1;
                    current = next.current;
                  }
                }).pipe(Effect.forkScoped({ startImmediately: true }));

                yield* Deferred.succeed(ready, undefined);

                return Stream.fromQueue(rebuilds);
              }),
            ),
          Stream.unwrap(
            // Probe before resolving so a tree swapped in between reads as a replacement.
            identity.pipe(
              Effect.tap((acquired) =>
                Effect.sync(() => {
                  previous = acquired;
                }),
              ),
              Effect.andThen(fs.readLink(entry).pipe(Effect.option)),
              Effect.flatMap((link) =>
                Option.isSome(link) ? resolveLinkedPath(entry, link.value) : Effect.succeed(entry),
              ),
              Effect.map((target) => {
                if (target === entry || target === NodePath.dirname(target)) return watchContents;
                return watchDirectoryReplacements(
                  (ready) => watchDirectoryEntry(NodePath.dirname(target), ready),
                  watchDirectoryReplacements(
                    (ready) => watchDirectoryEntry(target, ready),
                    watchContents,
                  ),
                );
              }),
            ),
          ),
        );
      }),
    ),
  );
};
