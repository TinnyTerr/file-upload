export { dirService } from "../public/src/features/directories/services/dirService";
export type {
	Directory,
	DirectoryLink,
} from "../public/src/features/directories/types";

import { dirService } from "../public/src/features/directories/services/dirService";

export const listDirectories = () => dirService.list();
export const createDirectory = (
	...args: Parameters<typeof dirService.create>
) => dirService.create(...args);
export const renameDirectory = (dirId: number, title: string) =>
	dirService.rename(dirId, title);
export const setDirectoryGalleryView = (dirId: number, galleryView: boolean) =>
	dirService.setGalleryView(dirId, galleryView);
export const moveDirectory = (
	dirId: number,
	parentDirectoryId: number | null,
) => dirService.move(dirId, parentDirectoryId);
export const copyDirectory = (
	dirId: number,
	parentDirectoryId: number | null,
) => dirService.copy(dirId, parentDirectoryId);
export const getDirectoryMembers = (dirId: number) => dirService.members(dirId);
export const removeDirectoryMember = (dirId: number, fileId: number) =>
	dirService.removeMember(dirId, fileId);
export const addDirectoryCollaborator = (dirId: number, username: string) =>
	dirService.addCollaborator(dirId, username);
export const removeDirectoryCollaborator = (dirId: number, userId: number) =>
	dirService.removeCollaborator(dirId, userId);
export const deleteDirectory = (dirId: number) => dirService.remove(dirId);
export const listDirectoryLinks = (dirId: number) =>
	dirService.listLinks(dirId);
export const createDirectoryLink = (
	...args: Parameters<typeof dirService.createLink>
) => dirService.createLink(...args);
export const updateDirectoryLink = (
	...args: Parameters<typeof dirService.updateLink>
) => dirService.updateLink(...args);
export const deleteDirectoryLink = (dirId: number, linkId: number) =>
	dirService.deleteLink(dirId, linkId);
