import { isElectron } from "../../env";
import { useClerkInstance } from "./clerkBridge";
import { useElectronClerkLoadFailed } from "./DeferredElectronAuth";

export function useClerkLoadFailed() {
  const clerk = useClerkInstance();
  const electronLoadFailed = useElectronClerkLoadFailed();
  return clerk?.status === "error" || (isElectron && electronLoadFailed);
}

export function retryClerkLoad() {
  // Clerk caches its failed script load for the life of the page and never
  // retries, so a reload is the only recovery.
  window.location.reload();
}
