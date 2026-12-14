import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createPwaUpdateController,
  type PwaUpdateRegisterCallbacks,
} from '../updateController';

interface MockWorker {
  state: ServiceWorkerState;
  postMessage: ReturnType<typeof vi.fn>;
  addEventListener: (type: string, listener: EventListener) => void;
  removeEventListener: (type: string, listener: EventListener) => void;
  setState: (next: ServiceWorkerState) => void;
}

function createMockWorker(initialState: ServiceWorkerState): MockWorker {
  const listeners = new Set<EventListener>();
  const worker: MockWorker = {
    state: initialState,
    postMessage: vi.fn(),
    addEventListener(type, listener) {
      if (type === 'statechange') listeners.add(listener);
    },
    removeEventListener(type, listener) {
      if (type === 'statechange') listeners.delete(listener);
    },
    setState(next) {
      worker.state = next;
      for (const l of Array.from(listeners)) {
        l(new Event('statechange'));
      }
    },
  };
  return worker;
}

function createMockContainer() {
  const listeners = new Set<EventListener>();
  return {
    addEventListener(type: string, listener: EventListener) {
      if (type === 'controllerchange') listeners.add(listener);
    },
    removeEventListener(type: string, listener: EventListener) {
      if (type === 'controllerchange') listeners.delete(listener);
    },
    dispatchControllerChange() {
      for (const l of Array.from(listeners)) {
        l(new Event('controllerchange'));
      }
    },
  };
}

describe('PwaUpdateController', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('reports up_to_date when registration.update() finds no waiting or installing worker', async () => {
    let nowMs = 1_700_000_000_000;
    const reg = {
      waiting: null as ServiceWorker | null,
      installing: null as ServiceWorker | null,
      update: vi.fn().mockResolvedValue(undefined),
    } as unknown as ServiceWorkerRegistration;

    const controller = createPwaUpdateController({
      now: () => nowMs,
      isOnline: () => true,
      getRegistration: async () => reg,
    });

    controller.init((callbacks) => {
      callbacks.onRegistered(reg);
      return vi.fn().mockResolvedValue(undefined);
    });

    const result = await controller.checkForUpdates();
    expect(reg.update).toHaveBeenCalledTimes(1);
    expect(result.outcome).toBe('up_to_date');
    expect(controller.getState()).toMatchObject({
      status: 'up_to_date',
      updateReady: false,
      isChecking: false,
      lastCheckedAt: nowMs,
      error: null,
    });

    controller.dispose();
  });

  it('waits for a newly discovered installing worker to finish precaching before reporting update_ready', async () => {
    const installingWorker = createMockWorker('installing');
    const reg = {
      waiting: null as ServiceWorker | null,
      installing: null as ServiceWorker | null,
      update: vi.fn().mockImplementation(async () => {
        (reg as unknown as { installing: MockWorker | null }).installing =
          installingWorker;
      }),
    } as unknown as ServiceWorkerRegistration;

    const controller = createPwaUpdateController({
      isOnline: () => true,
      getRegistration: async () => reg,
    });
    controller.init((callbacks) => {
      callbacks.onRegistered(reg);
      return vi.fn().mockResolvedValue(undefined);
    });

    const checkPromise = controller.checkForUpdates();
    await Promise.resolve();
    expect(controller.getState().isChecking).toBe(true);
    expect(controller.getState().status).toBe('checking');

    // Simulate SW finishing install and becoming waiting
    (reg as unknown as { installing: MockWorker | null }).installing = null;
    (reg as unknown as { waiting: MockWorker | null }).waiting =
      installingWorker;
    installingWorker.setState('installed');

    const result = await checkPromise;
    expect(result.outcome).toBe('update_ready');
    expect(controller.getState()).toMatchObject({
      status: 'update_ready',
      updateReady: true,
      isChecking: false,
    });

    controller.dispose();
  });

  it('activates via updateSW(true) when onNeedRefresh signaled, and via SKIP_WAITING + controllerchange fallback otherwise', async () => {
    // Case 1: vite-plugin-pwa onNeedRefresh path
    let savedCallbacks: PwaUpdateRegisterCallbacks | null = null;
    const updateSwSpy = vi.fn().mockResolvedValue(undefined);
    const reg1 = {
      waiting: null,
      installing: null,
      update: vi.fn().mockResolvedValue(undefined),
    } as unknown as ServiceWorkerRegistration;

    const c1 = createPwaUpdateController({
      isOnline: () => true,
      getRegistration: async () => reg1,
    });
    c1.init((callbacks) => {
      savedCallbacks = callbacks;
      callbacks.onRegistered(reg1);
      return updateSwSpy;
    });

    savedCallbacks!.onNeedRefresh();
    expect(c1.getState().updateReady).toBe(true);
    expect(await c1.applyUpdate()).toBe(true);
    expect(updateSwSpy).toHaveBeenCalledWith(true);
    expect(c1.getState().isApplying).toBe(true);
    c1.dispose();

    // Case 2: waiting worker discovered directly without onNeedRefresh
    const waitingWorker = createMockWorker('installed');
    const container = createMockContainer();
    const reloadSpy = vi.fn();
    const reg2 = {
      waiting: waitingWorker as unknown as ServiceWorker,
      installing: null,
      update: vi.fn().mockResolvedValue(undefined),
    } as unknown as ServiceWorkerRegistration;

    const c2 = createPwaUpdateController({
      isOnline: () => true,
      getRegistration: async () => reg2,
      getServiceWorkerContainer: () =>
        container as unknown as ServiceWorkerContainer,
      reloadPage: reloadSpy,
    });
    c2.init((callbacks) => {
      callbacks.onRegistered(reg2);
      return vi.fn().mockResolvedValue(undefined);
    });

    expect(c2.getState().updateReady).toBe(true);
    expect(await c2.applyUpdate()).toBe(true);
    expect(waitingWorker.postMessage).toHaveBeenCalledWith({
      type: 'SKIP_WAITING',
    });
    expect(reloadSpy).not.toHaveBeenCalled();

    container.dispatchControllerChange();
    expect(reloadSpy).toHaveBeenCalledTimes(1);
    c2.dispose();
  });

  it('throttles background visibilitychange and online update checks and never disrupts when offline', async () => {
    let nowMs = 1_000_000;
    let online = true;
    const reg = {
      waiting: null,
      installing: null,
      update: vi.fn().mockResolvedValue(undefined),
    } as unknown as ServiceWorkerRegistration;

    const controller = createPwaUpdateController({
      now: () => nowMs,
      isOnline: () => online,
      getRegistration: async () => reg,
      autoCheckCooldownMs: 60_000,
    });
    controller.init((callbacks) => {
      callbacks.onRegistered(reg);
      return vi.fn().mockResolvedValue(undefined);
    });

    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'visible',
    });

    // First resume triggers silent update check without changing visible status to up_to_date
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.waitFor(() => expect(reg.update).toHaveBeenCalledTimes(1));
    expect(controller.getState().status).toBe('idle');

    // Second resume within cooldown is throttled
    nowMs += 10_000;
    document.dispatchEvent(new Event('visibilitychange'));
    await Promise.resolve();
    expect(reg.update).toHaveBeenCalledTimes(1);

    // Offline skips auto-check even after cooldown
    nowMs += 120_000;
    online = false;
    window.dispatchEvent(new Event('online'));
    await Promise.resolve();
    expect(reg.update).toHaveBeenCalledTimes(1);

    // Hidden online event must NOT wake the PWA for a service worker update check
    nowMs += 120_000;
    online = true;
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'hidden',
    });
    window.dispatchEvent(new Event('online'));
    await Promise.resolve();
    expect(reg.update).toHaveBeenCalledTimes(1);

    // Back visible & online after cooldown runs check
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'visible',
    });
    window.dispatchEvent(new Event('online'));
    await vi.waitFor(() => expect(reg.update).toHaveBeenCalledTimes(2));

    controller.dispose();
  });

  it('reports offline, unsupported, and update errors gracefully without hanging', async () => {
    // Offline
    const offlineCtrl = createPwaUpdateController({
      isOnline: () => false,
      getRegistration: async () => undefined,
    });
    const offlineRes = await offlineCtrl.checkForUpdates();
    expect(offlineRes.outcome).toBe('offline');
    expect(offlineCtrl.getState().status).toBe('error');

    // Unsupported (no SW registration while online)
    const unsupportedCtrl = createPwaUpdateController({
      isOnline: () => true,
      getRegistration: async () => undefined,
    });
    const unsupportedRes = await unsupportedCtrl.checkForUpdates();
    expect(unsupportedRes.outcome).toBe('unsupported');
    expect(unsupportedCtrl.getState().status).toBe('idle');

    // Network/SW error during registration.update()
    const failingReg = {
      waiting: null,
      installing: null,
      update: vi.fn().mockRejectedValue(new Error('Network timeout')),
    } as unknown as ServiceWorkerRegistration;
    const errorCtrl = createPwaUpdateController({
      isOnline: () => true,
      getRegistration: async () => failingReg,
    });
    const errRes = await errorCtrl.checkForUpdates();
    expect(errRes.outcome).toBe('error');
    expect(errRes.message).toContain('Network timeout');
    expect(errorCtrl.getState()).toMatchObject({
      status: 'error',
      isChecking: false,
    });
  });

  it('deduplicates concurrent checks and promotes an in-flight silent check when user taps explicitly', async () => {
    let resolveUpdate!: () => void;
    const reg = {
      waiting: null,
      installing: null,
      update: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            resolveUpdate = resolve;
          }),
      ),
    } as unknown as ServiceWorkerRegistration;

    const controller = createPwaUpdateController({
      isOnline: () => true,
      getRegistration: async () => reg,
    });
    controller.init((callbacks) => {
      callbacks.onRegistered(reg);
      return vi.fn().mockResolvedValue(undefined);
    });

    const silentPromise = controller.checkForUpdates({ silent: true });
    const explicitPromise = controller.checkForUpdates();

    await vi.waitFor(() => expect(reg.update).toHaveBeenCalledTimes(1));
    expect(controller.getState().isChecking).toBe(true);

    resolveUpdate();
    const [r1, r2] = await Promise.all([silentPromise, explicitPromise]);
    expect(r1.outcome).toBe('up_to_date');
    expect(r2.outcome).toBe('up_to_date');
    expect(controller.getState().status).toBe('up_to_date');

    controller.dispose();
  });
});
