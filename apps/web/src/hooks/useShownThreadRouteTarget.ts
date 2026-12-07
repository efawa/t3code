import { useMatches } from "@tanstack/react-router";
import { useState } from "react";

import {
  getAppModalReturnThreadTarget,
  isAppModalPage,
} from "../components/sidebar/mainAppLocation";
import type { ThreadRouteTarget } from "../threadRoutes";
import { useThreadRouteTarget } from "./useThreadRouteTarget";

/** Settings and Usage render over the thread that opened them; that thread stays the shown one. */
export function useShownThreadRouteTarget() {
  const routeTarget = useThreadRouteTarget();
  // Read matches, not location, so this agrees with the params useThreadRouteTarget reads.
  const modalOpen = useMatches({
    select: (matches) => matches.some((match) => isAppModalPage(match.pathname)),
  });
  const [backgroundTarget, setBackgroundTarget] = useState<ThreadRouteTarget | null>(() =>
    modalOpen ? getAppModalReturnThreadTarget() : routeTarget,
  );
  if (!modalOpen && backgroundTarget !== routeTarget) {
    setBackgroundTarget(routeTarget);
  }
  const shownTarget = modalOpen ? backgroundTarget : routeTarget;
  return { shownTarget, modalOpen };
}
