export {
	type PublicFileInfo,
	previewPath,
	publicService,
	rawPath,
	thumbnailPath,
	type UploaderInfo,
} from "../public/src/features/download/services/publicService";
export {
	dirZipPath,
	type PublicDirCrumb,
	type PublicDirInfo,
	type PublicDirMember,
	type PublicDirNode,
	publicDirService,
} from "../public/src/features/folder-view/services/publicDirService";

import { publicService } from "../public/src/features/download/services/publicService";
import { publicDirService } from "../public/src/features/folder-view/services/publicDirService";

export const getPublicFileInfo = (slug: string) => publicService.fileInfo(slug);
export const fetchPublicFileChunked = (
	...args: Parameters<typeof publicService.fetchRawChunked>
) => publicService.fetchRawChunked(...args);
export const getPublicDirInfo = (slug: string, dir?: number | null) =>
	publicDirService.info(slug, dir);
export const unlockPublicDir = (slug: string, dir: number | null, ek: string) =>
	publicDirService.unlock(slug, dir, ek);
