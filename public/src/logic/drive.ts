import { driveService } from "../features/drive/services/driveService.ts";
import {
	type EncryptionChange,
	encryptionService,
} from "../features/drive/services/encryptionService.ts";
import type { DriveLocation } from "../features/drive/types.ts";

export {
	type DriveItem,
	itemKey,
	itemName,
	itemsOf,
} from "../features/drive/lib/items.ts";
export {
	type SortDir,
	type SortKey,
	sortItems,
} from "../features/drive/lib/sorting.ts";
export { driveService } from "../features/drive/services/driveService.ts";
export {
	type AccessSecretResult,
	type EncryptionChange,
	encryptionService,
	type SealResult,
} from "../features/drive/services/encryptionService.ts";
export type {
	DriveChildren,
	DriveLocation,
} from "../features/drive/types.ts";
export { drivePath, parseLocation } from "../features/drive/types.ts";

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
