import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { RegistryContext } from "@effect/atom-react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { availableScratchWorkspaceRoot } from "@t3tools/client-runtime/operations/projects";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts";
import type { AtomRegistry } from "effect/reactivity";
import { msg } from "gt-react";
import { useContext } from "react";

import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { m } from "~/i18n/messages";
import {
  type EnvironmentPresentation,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "~/state/environments";
import { projectEnvironment } from "~/state/projects";
import { type NewThreadHandler, useNewThreadHandler } from "./useHandleNewThread";

function reportScratchFailure(title: string, error: unknown) {
  toastManager.add(
    stackedThreadToast({
      type: "error",
      title,
      description: thrownErrorMessage(error, m) ?? m(msg("An error occurred.")),
    }),
  );
}

type ScratchEnvironment = Pick<EnvironmentPresentation, "connection" | "serverConfig"> & {
  readonly environmentId: EnvironmentId;
};

function isScratchEnvironmentConnecting(environment: ScratchEnvironment | undefined): boolean {
  if (environment === undefined) return false;
  const { phase, awaitingApproval } = environment.connection;
  return (
    phase === "available" ||
    phase === "connecting" ||
    (phase === "reconnecting" && !awaitingApproval)
  );
}

function cachedScratchRootForEnvironment(
  environment: ScratchEnvironment | undefined,
): string | null {
  return isScratchEnvironmentConnecting(environment)
    ? (environment?.serverConfig?.scratchWorkspaceRoot ?? null)
    : null;
}

function isScratchEnvironmentPending(environment: ScratchEnvironment | undefined): boolean {
  if (environment === undefined || environment.serverConfig !== null) return false;
  const { phase } = environment.connection;
  return (
    phase === "available" ||
    phase === "connecting" ||
    phase === "reconnecting" ||
    phase === "connected"
  );
}

export function createScratchProjectActions(input: {
  readonly environments: () => Iterable<ScratchEnvironment>;
  readonly isReady?: () => boolean;
  readonly primaryEnvironmentId: () => EnvironmentId | null;
  readonly registry: AtomRegistry.AtomRegistry;
  readonly handleNewThread: NewThreadHandler;
}) {
  const findEnvironment = (environmentId: EnvironmentId | null): ScratchEnvironment | undefined => {
    if (environmentId === null) return undefined;
    let environment: ScratchEnvironment | undefined;
    for (const entry of input.environments()) {
      if (entry.environmentId === environmentId) environment = entry;
    }
    return environment;
  };

  const scratchWorkspaceRootFor = (environmentId: EnvironmentId | null): string | null => {
    const environment = findEnvironment(environmentId);
    return availableScratchWorkspaceRoot(environment?.connection.phase, environment?.serverConfig);
  };

  const cachedScratchWorkspaceRootFor = (environmentId: EnvironmentId | null): string | null =>
    cachedScratchRootForEnvironment(findEnvironment(environmentId));

  // Same environment precedence as `scratchEnvironmentId`, using cached config while connecting.
  const cachedScratchWorkspaceRoot = (fallback: EnvironmentId | null): string | null => {
    const primary = input.primaryEnvironmentId();
    if (primary !== null) {
      const root = cachedScratchWorkspaceRootFor(primary);
      if (root !== null) return root;
    }
    if (fallback !== null) {
      const root = cachedScratchWorkspaceRootFor(fallback);
      if (root !== null) return root;
    }
    const offering = [...input.environments()]
      .map((entry) => cachedScratchRootForEnvironment(entry))
      .filter((root): root is string => root !== null);
    return offering.length === 1 ? (offering[0] ?? null) : null;
  };

  // The primary (local) environment wins; `fallback` only applies when it offers no scratch root.
  const scratchEnvironmentId = (fallback: EnvironmentId | null): EnvironmentId | null => {
    const primary = input.primaryEnvironmentId();
    if (primary !== null && scratchWorkspaceRootFor(primary) !== null) return primary;
    if (fallback !== null && scratchWorkspaceRootFor(fallback) !== null) return fallback;
    const offering = [...input.environments()].filter(
      (entry) => scratchWorkspaceRootFor(entry.environmentId) !== null,
    );
    return offering.length === 1 ? (offering[0]?.environmentId ?? null) : null;
  };

  const scratchAvailabilityPending = (fallback: EnvironmentId | null): boolean => {
    if (scratchEnvironmentId(fallback) !== null) return false;
    if (input.isReady && !input.isReady()) return true;
    const environments = [...input.environments()];
    if (environments.length === 0) return false;
    const primary = input.primaryEnvironmentId();
    if (primary !== null) {
      const primaryEntry = environments.find((entry) => entry.environmentId === primary);
      if (isScratchEnvironmentPending(primaryEntry)) return true;
    }
    if (fallback !== null && fallback !== primary) {
      const fallbackEntry = environments.find((entry) => entry.environmentId === fallback);
      if (isScratchEnvironmentPending(fallbackEntry)) return true;
    }
    if (primary === null && fallback === null) {
      return environments.some(isScratchEnvironmentPending);
    }
    return false;
  };

  const openScratchProject = async (
    environmentId: EnvironmentId,
    failureTitle = m(msg("Could not start without a project")),
  ): Promise<EnvironmentProject | null> => {
    const command = projectEnvironment.openScratch;
    const result = await runAtomCommand(
      input.registry,
      command,
      { environmentId, input: {} },
      { label: command.label, reportFailure: false, reportDefect: true },
    );
    if (result._tag === "Success") return result.value;
    if (!isAtomCommandInterrupted(result)) {
      reportScratchFailure(failureTitle, squashAtomCommandFailure(result));
    }
    return null;
  };

  const startScratchThread = async (environmentId: EnvironmentId) => {
    const project = await openScratchProject(environmentId);
    if (project) {
      await input
        .handleNewThread(scopeProjectRef(project.environmentId, project.id))
        .catch((error: unknown) =>
          reportScratchFailure(m(msg("Could not start without a project")), error),
        );
    }
  };

  return {
    scratchWorkspaceRootFor,
    cachedScratchWorkspaceRootFor,
    cachedScratchWorkspaceRoot,
    scratchEnvironmentId,
    scratchAvailabilityPending,
    openScratchProject,
    startScratchThread,
  };
}

export function useScratchProject() {
  const { environments, isReady } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const registry = useContext(RegistryContext);
  const handleNewThread = useNewThreadHandler();
  return createScratchProjectActions({
    environments: () => environments,
    isReady: () => isReady,
    primaryEnvironmentId: () => primaryEnvironmentId,
    registry,
    handleNewThread,
  });
}
