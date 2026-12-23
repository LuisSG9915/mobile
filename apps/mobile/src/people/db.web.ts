import type { FaceRow, Person, PhotoAnalysis, PhotoInput, PhotoState } from "./types";

/** Personas solo existe en Android. En web, la misma API sin datos ni efectos. */
export const getPhotoStates = (): Map<string, PhotoState> => new Map();
export const relocatePhotos = (
  _photos: Pick<PhotoInput, "assetId" | "uri" | "albumId">[],
): void => {};
export const beginPhoto = (_photo: PhotoInput): void => {};
export const savePhoto = (_photo: PhotoInput, _analysis: PhotoAnalysis): void => {};
export const forgetAssets = (_assetIds: string[]): void => {};
export const mergeSimilar = async (
  _shouldContinue: () => boolean,
  _pause: () => Promise<void>,
): Promise<number> => 0;
export const getPersons = (): Person[] => [];
export const getFaceRows = (_personId?: number): FaceRow[] => [];
export const getFaceCrop = (_faceId: number): string | null => null;
export const renamePerson = (_personId: number, _name: string | null): void => {};
export const setPersonHidden = (_personId: number, _hidden: boolean): void => {};
export const mergePersons = (_keepId: number, _dropId: number): void => {};
export const detachFromPerson = (_personId: number, _assetIds: string[]): void => {};
export const deleteAllFaces = (): void => {};
