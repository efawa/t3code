import {
  scopeProjectRef,
  scopedThreadKey,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import {
  deriveLogicalProjectKeyFromSettings,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import { DEFAULT_SERVER_SETTINGS, type T3ProjectFile } from "@t3tools/contracts";
import { resolveNewThreadEnvMode, resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";

import { sortScopedProjectsForSidebar } from "../components/Sidebar.logic";
import {
  composerDraftHasUserContent,
  markPromotedDraftThreadByRef,
  type DraftId,
  type DraftThreadEnvMode,
  useComposerDraftStore,
} from "../composerDraftStore";
import { isElectron } from "../env";
import { isHostedStaticApp } from "../hostedPairing";
import { getClientSettings, readOnboardingCompletedHint } from "../hooks/useSettings";
import { isLocalEnvironmentDisabled } from "../localEnvironment";
import { resolveProjectDefaultProviderModelSelection } from "../providerInstances";
import type { AppRouter } from "../router";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readProject, readProjects, readThreadShell, readThreadShells } from "../state/entities";
import { readUnloadedThreadCount } from "../state/olderSettledShelf";
import { environmentSummaries } from "../state/presentation";
import { environmentServerConfigsAtom } from "../state/server";
import { readBootPrimaryProjects } from "../state/shell";
import { resolveThreadRouteTarget } from "../threadRoutes";
import {
  resolveNewDraftStartFromOrigin,
  resolveNewThreadModelSelectionOverride,
} from "./chatThreadActions";
import { trackPendingWorkspaceDefault } from "./draftWorkspaceDefaults";
import { readSnapShotSetupResume } from "./snapShotSetupResume";
import { peekT3ProjectFile, readT3ProjectFile } from "./t3ProjectFileDefaults";
import { newDraftId, newThreadId } from "./utils";

interface PreparedBootDraft {
  readonly draftId: DraftId;
  readonly createdNew: boolean;
}

let preparedBootDraft: PreparedBootDraft | null = null;

function isBootDraftEligible(): boolean {
  if (typeof window === "undefined") return false;
  if (!isElectron || isLocalEnvironmentDisabled()) return false;
  if (readSnapShotSetupResume() !== null) return false;
  try {
    if (isHostedStaticApp(new URL(window.location.href))) return false;
  } catch {
    if (isHostedStaticApp()) return false;
  }
  return true;
}

function openBootDraftInternal(): PreparedBootDraft | null {
  if (!isElectron) return null;
  if (getClientSettings().onboardingCompletedAt === null && !readOnboardingCompletedHint()) {
    return null;
  }

  const liveProjects = readProjects();
  const hasHydratedProjects = liveProjects.length > 0;
  const projects = hasHydratedProjects ? liveProjects : readBootPrimaryProjects();
  const threads = hasHydratedProjects ? readThreadShells() : [];
  const mostRecentProject =
    sortScopedProjectsForSidebar(
      projects.filter((project) => project.archivedAt == null),
      threads,
      "updated_at",
    )[0] ?? null;
  if (mostRecentProject === null) return null;

  const projectRef = scopeProjectRef(mostRecentProject.environmentId, mostRecentProject.id);
  const project = hasHydratedProjects
    ? (readProject(projectRef) ?? mostRecentProject)
    : mostRecentProject;

  const projectGroupingSettings = selectProjectGroupingSettings(getClientSettings());
  const serverConfig = appAtomRegistry
    .get(environmentServerConfigsAtom)
    .get(projectRef.environmentId);
  const targetServerSettings = serverConfig?.settings ?? DEFAULT_SERVER_SETTINGS;
  const projectSettings = resolveProjectSettings(targetServerSettings, project.id, project);
  const configuredDefaultModelSelection = projectSettings.settings.defaultModelSelection ?? null;
  const store = useComposerDraftStore.getState();
  const fallbackResolution = resolveNewThreadModelSelection({
    defaultSelection:
      configuredDefaultModelSelection ??
      (store.stickyActiveProvider !== null
        ? null
        : resolveProjectDefaultProviderModelSelection(
            serverConfig?.providers ?? [],
            targetServerSettings,
            projectRef.projectId,
          )),
    fallbackSelection: targetServerSettings.fallbackModelSelection ?? null,
    providers: serverConfig?.providers ?? [],
    settings: targetServerSettings,
    projectId: projectRef.projectId,
    now: Date.now(),
  });
  const projectDefaultModelSelection = fallbackResolution.fallback
    ? fallbackResolution.selection
    : configuredDefaultModelSelection;
  const defaultRuntimeMode = projectSettings.settings.defaultRuntimeMode;
  const projectHasThreads =
    hasHydratedProjects &&
    (threads.some(
      (thread) =>
        thread.environmentId === projectRef.environmentId &&
        thread.projectId === projectRef.projectId,
    ) ||
      readUnloadedThreadCount(
        [{ environmentId: projectRef.environmentId, id: projectRef.projectId }],
        [],
      ) > 0);
  const envModeFor = (projectFile: T3ProjectFile | null): DraftThreadEnvMode =>
    resolveNewThreadEnvMode({
      projectSettings: resolveProjectSettings(
        targetServerSettings,
        project.id,
        project,
        projectFile,
      ),
      workspaceRoot: project.workspaceRoot,
      newProjectsRoot: serverConfig?.newProjectsRoot,
      projectHasThreads,
    });
  const startFromOriginFor = (envMode: DraftThreadEnvMode) =>
    resolveNewDraftStartFromOrigin({
      envMode,
      newWorktreesStartFromOrigin: projectSettings.settings.newWorktreesStartFromOrigin,
    });
  const resolveDefaultEnvMode = () => {
    const consultProjectFile =
      hasHydratedProjects &&
      projectSettings.settings.defaultThreadEnvMode === null &&
      appAtomRegistry
        .get(environmentSummaries.connectedEnvironmentIdsAtom)
        .includes(project.environmentId);
    if (!consultProjectFile) return { envMode: envModeFor(null), applyProjectFile: () => {} };
    const cachedProjectFile = peekT3ProjectFile(project.environmentId, project.workspaceRoot);
    if (cachedProjectFile !== undefined) {
      return { envMode: envModeFor(cachedProjectFile), applyProjectFile: () => {} };
    }
    const envMode = envModeFor(null);
    const applyProjectFile = (draftId: DraftId) => {
      const projectFileRead = readT3ProjectFile(project.environmentId, project.workspaceRoot);
      trackPendingWorkspaceDefault(
        draftId,
        projectRef,
        { envMode, startFromOrigin: startFromOriginFor(envMode) },
        projectFileRead.then((projectFile) => {
          const nextEnvMode = envModeFor(projectFile);
          return { envMode: nextEnvMode, startFromOrigin: startFromOriginFor(nextEnvMode) };
        }),
      );
    };
    return { envMode, applyProjectFile };
  };

  const logicalProjectKey = deriveLogicalProjectKeyFromSettings(project, projectGroupingSettings);
  const storedDraftThread = store.getDraftSessionByLogicalProjectKey(logicalProjectKey);
  const storedDraftThreadRef = storedDraftThread
    ? scopeThreadRef(storedDraftThread.environmentId, storedDraftThread.threadId)
    : null;
  const storedDraftLaunching =
    storedDraftThreadRef !== null &&
    store.launchingDraftThreadKeys?.[scopedThreadKey(storedDraftThreadRef)] === true;
  const storedDraftHasServerShell =
    storedDraftThreadRef !== null &&
    hasHydratedProjects &&
    readThreadShell(storedDraftThreadRef) !== null;
  const reusableStoredDraftThread =
    storedDraftThread !== null &&
    storedDraftThread.promotedTo == null &&
    storedDraftThreadRef !== null &&
    !storedDraftLaunching &&
    !storedDraftHasServerShell
      ? storedDraftThread
      : null;
  if (
    storedDraftThreadRef &&
    storedDraftThread !== null &&
    (storedDraftThread.promotedTo != null || storedDraftHasServerShell)
  ) {
    markPromotedDraftThreadByRef(storedDraftThreadRef);
  }
  const emptyStoredDraftThread =
    reusableStoredDraftThread &&
    !composerDraftHasUserContent(store.getComposerDraft(reusableStoredDraftThread.draftId))
      ? reusableStoredDraftThread
      : null;

  const defaultEnvMode = resolveDefaultEnvMode();
  const workspaceContext = {
    branch: null,
    worktreePath: null,
    envMode: defaultEnvMode.envMode,
    startFromOrigin: startFromOriginFor(defaultEnvMode.envMode),
    workspaceExplicit: false,
  } as const;

  if (emptyStoredDraftThread) {
    const sharedDraftThreadFields = {
      ...workspaceContext,
      runtimeMode: defaultRuntimeMode,
    };
    store.openDraftThread({
      logicalProjectKey,
      projectRef,
      draftId: emptyStoredDraftThread.draftId,
      contextUpdate: sharedDraftThreadFields,
      draftThreadOptions: {
        threadId: emptyStoredDraftThread.threadId,
        ...sharedDraftThreadFields,
      },
      applySticky: true,
      modelSelectionOverride: resolveNewThreadModelSelectionOverride({
        projectDefaultSelection: projectDefaultModelSelection ?? null,
        carrySelection: null,
        carrySourceDraftId: null,
        destinationDraftId: emptyStoredDraftThread.draftId,
      }),
    });
    defaultEnvMode.applyProjectFile(emptyStoredDraftThread.draftId);
    return { draftId: emptyStoredDraftThread.draftId, createdNew: false };
  }

  const draftId = newDraftId();
  const threadId = newThreadId();
  const createdAt = new Date().toISOString();
  store.openDraftThread({
    logicalProjectKey,
    projectRef,
    draftId,
    draftThreadOptions: {
      threadId,
      createdAt,
      branch: null,
      worktreePath: null,
      envMode: defaultEnvMode.envMode,
      startFromOrigin: startFromOriginFor(defaultEnvMode.envMode),
      runtimeMode: defaultRuntimeMode,
    },
    applySticky: true,
    modelSelectionOverride: resolveNewThreadModelSelectionOverride({
      projectDefaultSelection: projectDefaultModelSelection ?? null,
      carrySelection: null,
      carrySourceDraftId: null,
      destinationDraftId: draftId,
    }),
  });
  defaultEnvMode.applyProjectFile(draftId);
  return { draftId, createdNew: true };
}

/**
 * Opens or reuses the boot draft thread synchronously so Electron returning launches render
 * ChatView and `.composer-tiptap` on the first React pass without a blank `/` frame.
 */
export function tryOpenBootDraft(): DraftId | null {
  return openBootDraftInternal()?.draftId ?? null;
}

/**
 * Sets the hash URL to `/draft/$draftId` before TanStack Router creates its hash history so
 * `router.load()` resolves `/_chat/draft/$draftId` in a single pass instead of matching `/` and
 * throwing a redirect.
 */
export function tryPrepareBootDraftHashBeforeRouter(): DraftId | null {
  if (!isBootDraftEligible()) return null;
  const hash = window.location.hash;
  if (hash !== "" && hash !== "#" && hash !== "#/") return null;
  const prepared = openBootDraftInternal();
  if (prepared === null) return null;
  preparedBootDraft = prepared;
  try {
    window.history.replaceState(
      window.history.state,
      "",
      `${window.location.pathname}${window.location.search}#/draft/${encodeURIComponent(prepared.draftId)}`,
    );
  } catch {
    window.location.hash = `#/draft/${encodeURIComponent(prepared.draftId)}`;
  }
  return prepared.draftId;
}

/**
 * Re-evaluates the boot draft once cached projects, threads, and serverConfig hydrate from
 * IndexedDB so first paint uses real thread recency, worktree defaults, and model selection.
 */
export async function reconcileBootDraftAfterCacheHydration(router: AppRouter): Promise<void> {
  const provisional = preparedBootDraft;
  preparedBootDraft = null;
  if (!isBootDraftEligible() || readProjects().length === 0) return;

  const activeTarget = resolveThreadRouteTarget(router.state.matches.at(-1)?.params ?? {});
  if (provisional !== null) {
    if (
      activeTarget?.kind !== "draft" ||
      activeTarget.draftId !== provisional.draftId ||
      composerDraftHasUserContent(
        useComposerDraftStore.getState().getComposerDraft(provisional.draftId),
      )
    ) {
      return;
    }
  } else if (
    router.state.location.pathname !== "/" ||
    !router.state.matches.some((match) => match.routeId === "/_chat")
  ) {
    return;
  }

  const next = openBootDraftInternal();
  if (next === null) return;
  if (provisional !== null && next.draftId === provisional.draftId) return;

  if (provisional !== null && provisional.createdNew) {
    useComposerDraftStore.getState().clearDraftThread(provisional.draftId);
  }
  await router.navigate({
    to: "/draft/$draftId",
    params: { draftId: next.draftId },
    replace: true,
  });
}
