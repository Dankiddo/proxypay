/**
 * Synchronous secret access for config loaders that cannot await.
 *
 * Values are read from the process environment on every call so rotated
 * secrets (updated in the environment / secret store and signalled via
 * notifySecretsRefreshed) are picked up on the next reload without a
 * redeploy. Async consumers should prefer the SecretAccessor in
 * ./secrets, which caches and refreshes versioned secrets.
 */

type SecretsRefreshedListener = () => void;

const listeners = new Set<SecretsRefreshedListener>();

/** Read a secret by name, or undefined when it is not configured. */
export function getSecret(name: string): string | undefined {
  return process.env[name];
}

/**
 * Subscribe to secret-refresh notifications. Returns an unsubscribe
 * function.
 */
export function onSecretsRefreshed(
  listener: SecretsRefreshedListener,
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Signal that secrets have been rotated/refreshed. */
export function notifySecretsRefreshed(): void {
  for (const listener of Array.from(listeners)) {
    try {
      listener();
    } catch (error) {
      console.error("Secret refresh listener failed:", error);
    }
  }
}
