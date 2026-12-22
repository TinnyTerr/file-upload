export {
	type PublicFileInfo,
	previewPath,
	publicService,
	rawPath,
	thumbnailPath,
	type UploaderInfo,
} from "../features/download/services/publicService.ts";
export {
	dirZipPath,
	type PublicDirCrumb,
	type PublicDirInfo,
	type PublicDirMember,
	type PublicDirNode,
	publicDirService,
} from "../features/folder-view/services/publicDirService.ts";

import { publicService } from "../features/download/services/publicService.ts";
import { publicDirService } from "../features/folder-view/services/publicDirService.ts";

export const getPublicFileInfo = (slug: string) => publicService.fileInfo(slug);
export const fetchPublicFileChunked = (
	...args: Parameters<typeof publicService.fetchRawChunked>
) => publicService.fetchRawChunked(...args);
export const getPublicDirInfo = (slug: string, dir?: number | null) =>
	publicDirService.info(slug, dir);
export const unlockPublicDir = (slug: string, dir: number | null, ek: string) =>
	publicDirService.unlock(slug, dir, ek);
