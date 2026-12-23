/** Personas solo existe en Android. En web, la misma API sin efecto. */
export const peopleSupported = (): boolean => false;
export const isPeopleEnabled = (): boolean => false;
export const stopIndexing = (): void => {};
export const enablePeople = (): void => {};
export const disablePeople = (): void => {};
export const indexPeople = async (): Promise<void> => {};
export const usePeopleIndexer = (_ready: boolean): void => {};
