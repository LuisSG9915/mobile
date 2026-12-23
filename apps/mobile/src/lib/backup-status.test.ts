import { describe, expect, it } from "vitest";
import { isHuaweiFamily, resolveBackupStatus, wholePercent } from "./backup-status";
import { mediaAccessOf } from "./media-access";

const base = {
  paused: false,
  access: "all" as const,
  noAlbumsSelected: false,
  running: false,
  wifiOnly: false,
  pending: 0,
  failed: 0,
};

describe("resolveBackupStatus", () => {
  it("solo está al día con acceso completo, sin pendientes ni errores", () => {
    expect(resolveBackupStatus(base)).toBe("up_to_date");
    expect(resolveBackupStatus({ ...base, access: "limited" })).toBe("limited_access");
    expect(resolveBackupStatus({ ...base, access: "none" })).toBe("no_access");
    expect(resolveBackupStatus({ ...base, failed: 2 })).toBe("failed");
  });

  it("distingue subir, esperar Wi-Fi y estar en cola", () => {
    expect(resolveBackupStatus({ ...base, pending: 3, running: true })).toBe("uploading");
    expect(resolveBackupStatus({ ...base, pending: 3, wifiOnly: true })).toBe("waiting_wifi");
    expect(resolveBackupStatus({ ...base, pending: 3 })).toBe("queued");
  });

  it("la pausa y los álbumes vacíos se informan aunque haya pendientes", () => {
    expect(resolveBackupStatus({ ...base, pending: 3, paused: true })).toBe("paused");
    expect(resolveBackupStatus({ ...base, noAlbumsSelected: true })).toBe("no_albums");
  });
});

describe("wholePercent", () => {
  it("no redondea a 100 si falta algo", () => {
    expect(wholePercent(955 / 957)).toBe(99);
    expect(wholePercent(1)).toBe(100);
    expect(wholePercent(0.29)).toBe(29);
    expect(wholePercent(0)).toBe(0);
  });
});

describe("mediaAccessOf", () => {
  it("granted con acceso parcial no cuenta como acceso completo", () => {
    expect(mediaAccessOf({ granted: true, accessPrivileges: "limited" })).toBe("limited");
    expect(mediaAccessOf({ granted: true, accessPrivileges: "all" })).toBe("all");
    expect(mediaAccessOf({ granted: true })).toBe("all");
    expect(mediaAccessOf({ granted: false, accessPrivileges: "none" })).toBe("none");
  });
});

describe("isHuaweiFamily", () => {
  it("reconoce Huawei y Honor", () => {
    expect(isHuaweiFamily("HUAWEI")).toBe(true);
    expect(isHuaweiFamily("Honor")).toBe(true);
    expect(isHuaweiFamily("samsung")).toBe(false);
    expect(isHuaweiFamily(undefined)).toBe(false);
  });
});
