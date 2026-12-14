/**
 * PWA Service Worker Update Controller (ADR-01, CUJ-08).
 *
 * - Keeps `registerType: 'prompt'` non-disruptive so active recordings are never
 *   interrupted by an unexpected page reload.
 * - Captures the active `ServiceWorkerRegistration` (via `onRegisteredSW` or
 *   `navigator.serviceWorker.getRegistration()`) so users can force an immediate
 *   update check from Settings -> App -> Storage & App without clearing site data.
 * - Waits for any newly discovered `installing` service worker to finish precaching
 *   before reporting "up to date" vs. "update ready".
 * - Silently checks for updates when returning to the app from the background
 *   (`visibilitychange` -> `visible`) or regaining network (`online`), throttled
 *   by a cooldown so rapid app switching never spams network requests.
 */

export type PwaUpdateStatus =
  | 'idle'
  | 'checking'
  | 'update_ready'
  | 'up_to_date'
  | 'applying'
  | 'error';

export interface PwaUpdateState {
  status: PwaUpdateStatus;
  updateReady: boolean;
  isChecking: boolean;
  isApplying: boolean;
  lastCheckedAt: number | null;
  error: string | null;
}

export type CheckForUpdateOutcome =
  | 'update_ready'
  | 'up_to_date'
  | 'offline'
  | 'unsupported'
  | 'error';

export interface CheckForUpdateResult {
  outcome: CheckForUpdateOutcome;
  message: string;
}

export interface PwaUpdateRegisterCallbacks {
  onNeedRefresh: () => void;
  onRegistered: (registration: ServiceWorkerRegistration | undefined) => void;
  onRegisterError: (error: unknown) => void;
}

export type PwaUpdateRegisterFn = (
  callbacks: PwaUpdateRegisterCallbacks,
) => (reloadPage?: boolean) => Promise<void>;

export interface PwaUpdateControllerEnv {
  now?: () => number;
  isOnline?: () => boolean;
  getRegistration?: () => Promise<ServiceWorkerRegistration | undefined>;
  getServiceWorkerContainer?: () => ServiceWorkerContainer | undefined;
  reloadPage?: () => void;
  autoCheckCooldownMs?: number;
  installWaitTimeoutMs?: number;
}

export const AUTO_UPDATE_CHECK_COOLDOWN_MS = 5 * 60 * 1000; // 5 minutes
export const INSTALLING_WORKER_TIMEOUT_MS = 15_000;

type StateListener = (state: PwaUpdateState) => void;

function defaultIsOnline(): boolean {
  if (typeof navigator === 'undefined') return true;
  return navigator.onLine !== false;
}

function defaultGetServiceWorkerContainer():
  | ServiceWorkerContainer
  | undefined {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
    return undefined;
  }
  return navigator.serviceWorker;
}

async function defaultGetRegistration(): Promise<
  ServiceWorkerRegistration | undefined
> {
  const container = defaultGetServiceWorkerContainer();
  if (!container || typeof container.getRegistration !== 'function') {
    return undefined;
  }
  try {
    return await container.getRegistration();
  } catch {
    return undefined;
  }
}

function defaultReloadPage(): void {
  if (typeof window !== 'undefined' && window.location) {
    window.location.reload();
  }
}

type InstallingSettleOutcome = 'installed' | 'activated' | 'redundant' | 'timeout';

function waitForInstallingWorker(
  worker: ServiceWorker,
  timeoutMs: number,
): Promise<InstallingSettleOutcome> {
  if (worker.state === 'installed') return Promise.resolve('installed');
  if (worker.state === 'activated') return Promise.resolve('activated');
  if (worker.state === 'redundant') return Promise.resolve('redundant');

  return new Promise<InstallingSettleOutcome>((resolve) => {
    let settled = false;
    const finish = (outcome: InstallingSettleOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (typeof worker.removeEventListener === 'function') {
        worker.removeEventListener('statechange', onStateChange);
      }
      resolve(outcome);
    };

    const onStateChange = () => {
      if (worker.state === 'installed') {
        finish('installed');
      } else if (worker.state === 'activated') {
        finish('activated');
      } else if (worker.state === 'redundant') {
        finish('redundant');
      }
    };

    const timer = setTimeout(() => finish('timeout'), timeoutMs);
    if (typeof worker.addEventListener === 'function') {
      worker.addEventListener('statechange', onStateChange);
    } else {
      finish('timeout');
    }
  });
}

export class PwaUpdateController {
  private status: PwaUpdateStatus = 'idle';
  private updateReady = false;
  private isChecking = false;
  private isApplying = false;
  private lastCheckedAt: number | null = null;
  private lastAutoCheckAt: number | null = null;
  private error: string | null = null;

  private registration: ServiceWorkerRegistration | undefined = undefined;
  private updateSW: ((reloadPage?: boolean) => Promise<void>) | undefined =
    undefined;
  private needRefreshSignaled = false;
  private initialized = false;
  private listeners = new Set<StateListener>();
  private inFlightCheck: Promise<CheckForUpdateResult> | null = null;
  private explicitCheckWaiting = false;

  private readonly now: () => number;
  private readonly isOnline: () => boolean;
  private readonly getRegistration: () => Promise<
    ServiceWorkerRegistration | undefined
  >;
  private readonly getServiceWorkerContainer: () =>
    | ServiceWorkerContainer
    | undefined;
  private readonly reloadPage: () => void;
  private readonly autoCheckCooldownMs: number;
  private readonly installWaitTimeoutMs: number;

  constructor(env: PwaUpdateControllerEnv = {}) {
    this.now = env.now ?? (() => Date.now());
    this.isOnline = env.isOnline ?? defaultIsOnline;
    this.getRegistration = env.getRegistration ?? defaultGetRegistration;
    this.getServiceWorkerContainer =
      env.getServiceWorkerContainer ?? defaultGetServiceWorkerContainer;
    this.reloadPage = env.reloadPage ?? defaultReloadPage;
    this.autoCheckCooldownMs =
      env.autoCheckCooldownMs ?? AUTO_UPDATE_CHECK_COOLDOWN_MS;
    this.installWaitTimeoutMs =
      env.installWaitTimeoutMs ?? INSTALLING_WORKER_TIMEOUT_MS;
  }

  init(registerFn?: PwaUpdateRegisterFn): void {
    if (this.initialized) return;
    this.initialized = true;

    if (registerFn) {
      try {
        this.updateSW = registerFn({
          onNeedRefresh: () => {
            this.needRefreshSignaled = true;
            this.markUpdateReady();
          },
          onRegistered: (registration) => {
            this.registration = registration;
            if (registration?.waiting) {
              this.markUpdateReady();
            }
          },
          onRegisterError: () => {
            // Leave registration undefined; manual checks will report cleanly.
          },
        });
      } catch {
        // Ignore registration errors in unsupported environments
      }
    }

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.handleVisibilityChange);
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('online', this.handleOnline);
    }
  }

  dispose(): void {
    if (!this.initialized) return;
    this.initialized = false;
    if (typeof document !== 'undefined') {
      document.removeEventListener(
        'visibilitychange',
        this.handleVisibilityChange,
      );
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', this.handleOnline);
    }
  }

  private handleVisibilityChange = (): void => {
    if (
      typeof document !== 'undefined' &&
      document.visibilityState === 'visible'
    ) {
      this.triggerSilentAutoCheck();
    }
  };

  private handleOnline = (): void => {
    if (
      typeof document !== 'undefined' &&
      document.visibilityState === 'hidden'
    ) {
      return;
    }
    this.triggerSilentAutoCheck();
  };

  private triggerSilentAutoCheck(): void {
    if (this.updateReady || this.isChecking || this.isApplying) return;
    if (!this.isOnline()) return;

    const now = this.now();
    const lastAttempt = Math.max(
      this.lastAutoCheckAt ?? 0,
      this.lastCheckedAt ?? 0,
    );
    if (lastAttempt > 0 && now - lastAttempt < this.autoCheckCooldownMs) {
      return;
    }

    this.lastAutoCheckAt = now;
    void this.checkForUpdates({ silent: true });
  }

  private markUpdateReady(): void {
    this.updateReady = true;
    this.error = null;
    if (!this.isApplying) {
      this.status = 'update_ready';
    }
    this.emit();
  }

  getState(): PwaUpdateState {
    return {
      status: this.status,
      updateReady: this.updateReady,
      isChecking: this.isChecking,
      isApplying: this.isApplying,
      lastCheckedAt: this.lastCheckedAt,
      error: this.error,
    };
  }

  subscribe(listener: StateListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private async resolveRegistration(): Promise<
    ServiceWorkerRegistration | undefined
  > {
    if (this.registration) return this.registration;
    const found = await this.getRegistration();
    if (found) {
      this.registration = found;
    }
    return found;
  }

  /**
   * Forces a service worker update check (`registration.update()`), waiting for
   * any newly discovered `installing` worker to settle before returning.
   */
  async checkForUpdates(options?: {
    silent?: boolean;
  }): Promise<CheckForUpdateResult> {
    const silent = Boolean(options?.silent);

    if (this.updateReady) {
      this.markUpdateReady();
      return {
        outcome: 'update_ready',
        message: 'A new version of StoryTape is ready — tap Update Now.',
      };
    }

    if (this.inFlightCheck) {
      if (!silent) {
        this.explicitCheckWaiting = true;
        if (!this.isChecking) {
          this.isChecking = true;
          this.status = 'checking';
          this.error = null;
          this.emit();
        }
      }
      return this.inFlightCheck;
    }

    this.explicitCheckWaiting = !silent;
    if (!silent) {
      this.isChecking = true;
      this.status = 'checking';
      this.error = null;
      this.emit();
    }

    const run = (async (): Promise<CheckForUpdateResult> => {
      try {
        const reg = await this.resolveRegistration();

        // Already waiting before we even hit the network
        if (reg?.waiting) {
          this.lastCheckedAt = this.now();
          this.isChecking = false;
          this.markUpdateReady();
          return {
            outcome: 'update_ready',
            message: 'A new version of StoryTape is ready — tap Update Now.',
          };
        }

        if (!reg || typeof reg.update !== 'function') {
          this.isChecking = false;
          if (!this.isOnline()) {
            const msg =
              'You are offline — reconnect to check for app updates.';
            if (this.explicitCheckWaiting) {
              this.status = 'error';
              this.error = msg;
              this.emit();
            }
            return { outcome: 'offline', message: msg };
          }
          const msg =
            'App updates are managed by the browser here — reload to get the latest version.';
          if (this.explicitCheckWaiting) {
            this.status = 'idle';
            this.error = null;
            this.emit();
          }
          return { outcome: 'unsupported', message: msg };
        }

        if (!this.isOnline()) {
          const msg = 'You are offline — reconnect to check for app updates.';
          this.isChecking = false;
          if (this.explicitCheckWaiting) {
            this.status = 'error';
            this.error = msg;
            this.emit();
          }
          return { outcome: 'offline', message: msg };
        }

        await reg.update();

        // Wait for any newly discovered installing worker to finish precaching
        if (reg.installing && !reg.waiting && !this.updateReady) {
          await waitForInstallingWorker(
            reg.installing,
            this.installWaitTimeoutMs,
          );
        }

        this.lastCheckedAt = this.now();
        this.isChecking = false;

        if (this.updateReady || reg.waiting) {
          this.markUpdateReady();
          return {
            outcome: 'update_ready',
            message: 'A new version of StoryTape is ready — tap Update Now.',
          };
        }

        if (this.explicitCheckWaiting) {
          this.status = 'up_to_date';
          this.error = null;
          this.emit();
        }
        return {
          outcome: 'up_to_date',
          message: 'StoryTape is up to date.',
        };
      } catch (err) {
        this.isChecking = false;
        const offlineNow = !this.isOnline();
        const msg = offlineNow
          ? 'You are offline — reconnect to check for app updates.'
          : err instanceof Error && err.message
            ? `Could not check for updates: ${err.message}`
            : 'Could not check for updates right now.';
        if (this.explicitCheckWaiting) {
          this.status = 'error';
          this.error = msg;
          this.emit();
        }
        return {
          outcome: offlineNow ? 'offline' : 'error',
          message: msg,
        };
      } finally {
        this.inFlightCheck = null;
        this.explicitCheckWaiting = false;
      }
    })();

    this.inFlightCheck = run;
    return run;
  }

  /**
   * Activates a waiting service worker (`SKIP_WAITING`) and reloads the app into
   * the new build cleanly without clearing IndexedDB or Drive auth persistence.
   */
  async applyUpdate(): Promise<boolean> {
    if (this.isApplying) return true;

    const reg = await this.resolveRegistration();
    const waitingWorker = reg?.waiting ?? null;
    const canUseRegisterSw = Boolean(this.updateSW && this.needRefreshSignaled);

    if (!waitingWorker && !canUseRegisterSw) {
      return false;
    }

    this.isApplying = true;
    this.status = 'applying';
    this.error = null;
    this.emit();

    try {
      if (canUseRegisterSw && this.updateSW) {
        await this.updateSW(true);
        return true;
      }

      if (waitingWorker) {
        const container = this.getServiceWorkerContainer();
        let reloaded = false;
        const triggerReload = () => {
          if (reloaded) return;
          reloaded = true;
          this.reloadPage();
        };

        if (container && typeof container.addEventListener === 'function') {
          const onControllerChange = () => {
            container.removeEventListener(
              'controllerchange',
              onControllerChange,
            );
            triggerReload();
          };
          container.addEventListener('controllerchange', onControllerChange);
        }

        waitingWorker.postMessage({ type: 'SKIP_WAITING' });
        return true;
      }

      this.isApplying = false;
      this.status = this.updateReady ? 'update_ready' : 'idle';
      this.emit();
      return false;
    } catch (err) {
      this.isApplying = false;
      this.status = 'error';
      this.error =
        err instanceof Error && err.message
          ? `Could not apply update: ${err.message}`
          : 'Could not apply update right now.';
      this.emit();
      return false;
    }
  }

  /** Test helper to reset internal state cleanly between unit tests. */
  resetForTests(): void {
    this.dispose();
    this.status = 'idle';
    this.updateReady = false;
    this.isChecking = false;
    this.isApplying = false;
    this.lastCheckedAt = null;
    this.lastAutoCheckAt = null;
    this.error = null;
    this.registration = undefined;
    this.updateSW = undefined;
    this.needRefreshSignaled = false;
    this.inFlightCheck = null;
    this.explicitCheckWaiting = false;
    this.emit();
  }

  private emit(): void {
    const state = this.getState();
    this.listeners.forEach((listener) => listener(state));
  }
}

export function createPwaUpdateController(
  env?: PwaUpdateControllerEnv,
): PwaUpdateController {
  return new PwaUpdateController(env);
}

export const pwaUpdateController = new PwaUpdateController();
