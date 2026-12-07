import React from "react";
import ReactDOM from "react-dom/client";

import "@fontsource-variable/inter";
import "./index.css";

import { trackKeyboardLayout } from "./keyboardLayout";
import { hasCloudPublicConfig } from "./cloud/publicConfig";
import { isElectron } from "./env";
import { startAppServices } from "./appInit";
import { AppRoot } from "./AppRoot";
import { whenLocaleReady } from "./i18n/runtime";
import { chunkLoadState } from "./lib/chunkReloadGuard";

const BOOT_FONTS_TIMEOUT_MS = 250;
const BOOT_REVEAL_FAILSAFE_MS = 100;

function waitForFontsReady(timeoutMs: number): Promise<void> {
  const fontsReady = document.fonts?.ready;
  if (fontsReady === undefined) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      globalThis.clearTimeout(timer);
      resolve();
    };
    const timer = globalThis.setTimeout(finish, timeoutMs);
    void fontsReady.then(finish, finish);
  });
}

function schedulePostCommitReveal(): void {
  if (typeof window.desktopBridge?.revealWindow !== "function") return;
  let revealed = false;
  let frameA: number | null = null;
  let frameB: number | null = null;
  let failsafeTimer: ReturnType<typeof globalThis.setTimeout> | null = null;
  const revealOnce = () => {
    if (revealed) return;
    revealed = true;
    if (frameA !== null && typeof window.cancelAnimationFrame === "function") {
      window.cancelAnimationFrame(frameA);
      frameA = null;
    }
    if (frameB !== null && typeof window.cancelAnimationFrame === "function") {
      window.cancelAnimationFrame(frameB);
      frameB = null;
    }
    if (failsafeTimer !== null) {
      globalThis.clearTimeout(failsafeTimer);
      failsafeTimer = null;
    }
    void window.desktopBridge?.revealWindow().catch(() => undefined);
  };
  // Race 2x rAF with a 100ms timer so hidden Wayland compositors that pause rAF still reveal.
  failsafeTimer = globalThis.setTimeout(revealOnce, BOOT_REVEAL_FAILSAFE_MS);
  if (typeof window.requestAnimationFrame === "function") {
    frameA = window.requestAnimationFrame(() => {
      frameA = null;
      frameB = window.requestAnimationFrame(() => {
        frameB = null;
        revealOnce();
      });
    });
  } else {
    revealOnce();
  }
}

const clerkPublishableKey = import.meta.env.VITE_CLERK_PUBLISHABLE_KEY as string | undefined;

// Split by runtime to keep Clerk out of local startup and clerk-js out of browser builds.
// Electron mounts its Clerk shell after first paint via DeferredElectronAuthHost so clerk-js never blocks boot.
const managedAuthShellModule =
  !isElectron && clerkPublishableKey && hasCloudPublicConfig()
    ? import("./components/clerk/BrowserManagedAuthShell")
    : null;

const stopTrackingKeyboardLayout = trackKeyboardLayout();
import.meta.hot?.dispose(stopTrackingKeyboardLayout);

const router = startAppServices();

const initialRouteLoad = router.load();
if (isElectron) {
  // Preload the /_chat route chunk while initial route resolution runs.
  const chatRoute = router.routesById["/_chat"];
  const { matchedRoutes } = router.getMatchedRoutes(router.state.location.pathname);
  if (matchedRoutes.includes(chatRoute)) {
    void router.loadRouteChunk(chatRoute)?.catch(() => undefined);
  }
}

const app = <AppRoot router={router} />;

export const startup = Promise.all([
  managedAuthShellModule?.then((module) => module.default) ?? null,
  initialRouteLoad,
  // English resolves synchronously without a chunk load; non-English loads in parallel with routes.
  whenLocaleReady(),
  waitForFontsReady(BOOT_FONTS_TIMEOUT_MS),
  router.waitForBootHydration?.() ?? null,
])
  .then(async ([ManagedAuthShell]) => {
    // Route chunk failures resolve router.load() and surface later through the error boundary.
    if (chunkLoadState.reloadScheduled) return;
    await router.reconcileBootRoute?.();
    if (chunkLoadState.reloadScheduled) return;
    ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
      <React.StrictMode>
        {ManagedAuthShell && clerkPublishableKey ? (
          <ManagedAuthShell publishableKey={clerkPublishableKey}>{app}</ManagedAuthShell>
        ) : (
          app
        )}
      </React.StrictMode>,
    );
    schedulePostCommitReveal();
  })
  .catch((error: unknown) => {
    if (chunkLoadState.reloadScheduled) return;
    throw error;
  });
