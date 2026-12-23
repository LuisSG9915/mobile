import { create } from "zustand";

export type PeopleStatus = "idle" | "running" | "offline" | "no_access" | "failed";

type PeopleState = {
  /** Cambia cada vez que hay que volver a leer personas o caras. */
  tick: number;
  status: PeopleStatus;
  done: number;
  total: number;
  emit: () => void;
  set: (patch: Partial<Pick<PeopleState, "status" | "done" | "total">>) => void;
};

export const usePeople = create<PeopleState>((set) => ({
  tick: 0,
  status: "idle",
  done: 0,
  total: 0,
  emit: () => set((s) => ({ tick: s.tick + 1 })),
  set: (patch) => set(patch),
}));
