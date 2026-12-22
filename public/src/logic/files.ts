import { filesService } from "../features/files/services/filesService.ts";

export {
	fileUrl,
	folderUrl,
	rawUrl,
	shareUrl,
} from "../features/files/lib/shareUrl.ts";
export {
	performUpload,
	type UploadOutcome,
	type UploadPhase,
	type UploadProgress,
} from "../features/files/lib/uploadCore.ts";
export { filesService } from "../features/files/services/filesService.ts";
export type * from "../features/files/types.ts";
export { isKeyHeldByUser } from "../features/files/types.ts";

export const listFiles = () => filesService.list();
export const getUsage = () => filesService.usage();
export const renameFile = (fileId: number, filename: string) =>
	filesService.rename(fileId, filename);
export const moveFile = (fileId: number, directoryId: number | null) =>
	filesService.move(fileId, directoryId);
export const copyFile = (fileId: number, directoryId: number | null) =>
	filesService.copy(fileId, directoryId);
export const deleteFile = (fileId: number) => filesService.delete(fileId);
export const saveToMyFiles = (slug: string) => filesService.saveToMyFiles(slug);
export const remoteUpload = (
	...args: Parameters<typeof filesService.remoteUpload>
) => filesService.remoteUpload(...args);
export const mintFileLink = (
	...args: Parameters<typeof filesService.mintLink>
) => filesService.mintLink(...args);
export const editFileLink = (
	...args: Parameters<typeof filesService.editLink>
) => filesService.editLink(...args);
export const deleteFileLink = (linkId: number) =>
	filesService.deleteLink(linkId);
