import { driveService } from "../public/src/features/drive/services/driveService";
import {
	type EncryptionChange,
	encryptionService,
} from "../public/src/features/drive/services/encryptionService";
import type { DriveLocation } from "../public/src/features/drive/types";

export {
	type DriveItem,
	itemKey,
	itemName,
	itemsOf,
} from "../public/src/features/drive/lib/items";
export {
	type SortDir,
	type SortKey,
	sortItems,
} from "../public/src/features/drive/lib/sorting";
export { driveService } from "../public/src/features/drive/services/driveService";
export {
	type AccessSecretResult,
	type EncryptionChange,
	encryptionService,
	type SealResult,
} from "../public/src/features/drive/services/encryptionService";
export type {
	DriveChildren,
	DriveLocation,
} from "../public/src/features/drive/types";
export { drivePath, parseLocation } from "../public/src/features/drive/types";

export const getDriveChildren = (loc: DriveLocation) =>
	driveService.children(loc);
export const searchDrive = (
	query: string,
	opts?: Parameters<typeof driveService.search>[1],
) => driveService.search(query, opts);
export const setDirectoryEncryption = (dirId: number, body: EncryptionChange) =>
	encryptionService.setDirectory(dirId, body);
export const setFileEncryption = (fileId: number, body: EncryptionChange) =>
	encryptionService.setFile(fileId, body);
export const setDirectoryAccess = (dirId: number, password?: string) =>
	encryptionService.setDirectoryAccess(dirId, password);
export const setFileAccess = (fileId: number, password?: string) =>
	encryptionService.setFileAccess(fileId, password);
export const sealFile = (fileId: number, password?: string) =>
	encryptionService.seal(fileId, password);
export const commitFileConversion = (
	newFileId: number,
	replacedFileId: number,
) => encryptionService.commitConversion(newFileId, replacedFileId);
