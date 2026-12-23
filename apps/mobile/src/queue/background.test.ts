import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  owner: "u1" as string | null,
  paused: false,
  pending: 0,
  appState: "background",
  schedules: [] as boolean[],
  nativeAvailable: true,
  registered: true,
  unregistered: 0,
  expoRegistered: 0,
  finished: [] as [string, string][],
  scans: 0,
  cancels: 0,
  passOpts: null as Record<string, unknown> | null,
  runPass: async (): Promise<string> => "drained",
  onAction: null as ((a: string) => void) | null,
}));

vi.mock("react-native", () => ({
  Platform: { OS: "android" },
  AppRegistry: { registerHeadlessTask: () => {} },
  AppState: {
    get currentState() {
      return h.appState;
    },
  },
}));
vi.mock("expo-background-task", () => ({
  BackgroundTaskResult: { Success: 1, Failed: 2 },
  BackgroundTaskStatus: { Available: 2 },
  getStatusAsync: async () => 2,
  registerTaskAsync: async () => void h.expoRegistered++,
  unregisterTaskAsync: async () => void h.unregistered++,
}));
vi.mock("expo-task-manager", () => ({
  defineTask: () => {},
  isTaskRegisteredAsync: async () => h.registered,
}));
vi.mock("../lib/store", () => ({ useSettings: { getState: () => ({ wifiOnly: true }) } }));
vi.mock("./db", () => ({
  getQueueOwner: () => h.owner,
  getQueueStats: () => ({ pending: h.pending }),
  initializeQueue: async () => {},
  isBackupPaused: () => h.paused,
}));
vi.mock("./foreground", () => ({
  scheduleNativeBackup: async (wifiOnly: boolean) => {
    if (h.nativeAvailable) h.schedules.push(wifiOnly);
    return h.nativeAvailable;
  },
  cancelNativeBackup: async () => {},
  finishNativeBackup: async (id: string, outcome: string) => void h.finished.push([id, outcome]),
  subscribeForegroundActions: (cb: (a: string) => void) => {
    h.onAction = cb;
    return () => {
      h.onAction = null;
    };
  },
}));
vi.mock("./processor", () => ({
  cancelQueue: () => void h.cancels++,
  processQueue: async (opts: Record<string, unknown>) => {
    h.passOpts = opts;
    return h.runPass();
  },
}));
vi.mock("./scanner", () => ({
  needsRecoveryScan: async () => false,
  scanLibrary: async () => void h.scans++,
}));

// @ts-expect-error -- import nativo explícito (vitest resolvería background.web.ts)
const load = () => import("./background.ts") as Promise<typeof import("./background")>;
const data = { runId: "r1", windowMs: 60_000, scan: false };

beforeEach(() => {
  Object.assign(h, {
    owner: "u1",
    paused: false,
    pending: 0,
    appState: "background",
    schedules: [],
    nativeAvailable: true,
    registered: true,
    unregistered: 0,
    expoRegistered: 0,
    finished: [],
    scans: 0,
    cancels: 0,
    passOpts: null,
    runPass: async () => "drained",
  });
});

describe("ventana de WorkManager", () => {
  it("comunica el resultado de la pasada y permite cortarla entre partes", async () => {
    h.pending = 3;
    h.runPass = async () => "more";
    await (await load()).runNativeWindow(data);
    expect(h.finished).toEqual([["r1", "more"]]);
    expect(h.passOpts).toMatchObject({ resumableWindow: true });
    expect(h.scans).toBe(0);
  });

  it("siempre responde al worker, aunque la pasada falle", async () => {
    h.runPass = async () => {
      throw new Error("boom");
    };
    await (await load()).runNativeWindow(data);
    expect(h.finished).toEqual([["r1", "waiting"]]);
  });

  it("no procesa sin dueño ni en pausa", async () => {
    const { runNativeWindow } = await load();
    h.owner = null;
    await runNativeWindow(data);
    h.owner = "u1";
    h.paused = true;
    await runNativeWindow({ ...data, runId: "r2" });
    expect(h.finished).toEqual([
      ["r1", "blocked"],
      ["r2", "blocked"],
    ]);
    expect(h.passOpts).toBeNull();
  });

  it("al reclamar el sistema la ventana, corta su pasada pero no la de la app abierta", async () => {
    const { runNativeWindow } = await load();
    h.runPass = async () => {
      h.onAction?.("stop_requested");
      return "waiting";
    };
    await runNativeWindow(data);
    expect(h.cancels).toBe(1);
    h.appState = "active";
    await runNativeWindow(data);
    expect(h.cancels).toBe(1);
  });

  it("escanea cuando lo dispara una foto nueva", async () => {
    h.pending = 5;
    await (await load()).runNativeWindow({ ...data, scan: true });
    expect(h.scans).toBe(1);
  });
});

describe("registerBackupTask", () => {
  it("usa WorkManager propio y retira la tarea de Expo", async () => {
    await (await load()).registerBackupTask();
    expect(h.schedules).toEqual([true]);
    expect(h.unregistered).toBe(1);
    expect(h.expoRegistered).toBe(0);
  });

  it("con un binario anterior conserva la tarea de Expo", async () => {
    h.nativeAvailable = false;
    await (await load()).registerBackupTask();
    expect(h.expoRegistered).toBe(1);
    expect(h.unregistered).toBe(0);
  });

  it("en pausa no programa nada", async () => {
    h.paused = true;
    await (await load()).registerBackupTask();
    expect(h.schedules).toEqual([]);
  });
});
