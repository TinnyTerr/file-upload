export {
	entryThumbnailUrl,
	mediaService,
	posterUrl,
	streamUrl,
} from "../features/media/services/mediaService.ts";
export type * from "../features/media/types.ts";

import { mediaService } from "../features/media/services/mediaService.ts";

export const getMediaLibrary = () => mediaService.library();
export const getMediaCollection = (slug: string) =>
	mediaService.collection(slug);
export const publishMedia = (
	...args: Parameters<typeof mediaService.publish>
) => mediaService.publish(...args);
export const unpublishMedia = (directoryId: number) =>
	mediaService.unpublish(directoryId);
export const listPlayKeys = () => mediaService.playKeys();
export const mintPlayKey = (
	...args: Parameters<typeof mediaService.mintPlayKey>
) => mediaService.mintPlayKey(...args);
export const revokePlayKey = (id: number) => mediaService.revokePlayKey(id);
