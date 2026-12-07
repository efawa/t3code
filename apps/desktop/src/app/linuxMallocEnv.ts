const DEFAULT_LINUX_MALLOC_ENV = {
  MALLOC_ARENA_MAX: "2",
  MALLOC_TRIM_THRESHOLD_: "131072",
  MALLOC_MMAP_THRESHOLD_: "131072",
} as const;

type DefaultLinuxMallocEnvKey = keyof typeof DEFAULT_LINUX_MALLOC_ENV;

const DEFAULT_LINUX_MALLOC_ENV_ENTRIES = Object.entries(DEFAULT_LINUX_MALLOC_ENV) as ReadonlyArray<
  readonly [DefaultLinuxMallocEnvKey, string]
>;

const injectedLinuxMallocEnvKeys = new Set<DefaultLinuxMallocEnvKey>();

/**
 * Bounds glibc malloc arenas and trim thresholds before Chromium helper processes spawn,
 * recording which keys were unset so the backend can strip T3-injected defaults before
 * spawning user terminals or agent subprocesses.
 */
export function applyDefaultLinuxMallocEnv(env: NodeJS.ProcessEnv): void {
  for (const [key, value] of DEFAULT_LINUX_MALLOC_ENV_ENTRIES) {
    if (env[key] === undefined) {
      env[key] = value;
      injectedLinuxMallocEnvKeys.add(key);
    }
  }
}

/**
 * Injects Linux glibc malloc defaults only when unset and emits T3CODE_STRIP_INJECTED_MALLOC_ENV=1
 * whenever T3 supplied those defaults (either here or earlier in DesktopPreReadyPlatform) so the
 * server can strip them from process.env before spawning user terminals or agent tools.
 */
export function resolveLinuxBackendMallocEnv(hostEnv: NodeJS.ProcessEnv): Record<string, string> {
  const patch: Record<string, string> = {};
  let injectedAny = false;
  for (const [key, value] of DEFAULT_LINUX_MALLOC_ENV_ENTRIES) {
    const existing = hostEnv[key];
    if (existing === undefined || existing === "") {
      patch[key] = value;
      injectedAny = true;
    } else if (injectedLinuxMallocEnvKeys.has(key) && existing === value) {
      injectedAny = true;
    }
  }
  if (injectedAny) {
    patch.T3CODE_STRIP_INJECTED_MALLOC_ENV = "1";
  }
  return patch;
}
