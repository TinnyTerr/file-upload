export {
	type DropboxInfo,
	type DropboxLink,
	type DropboxReceived,
	type DropboxSummary,
	type DropboxUploadProgress,
	dropboxService,
	passwordFromHash,
	receiveUrl,
	withPassword,
} from "../public/src/features/dropbox/services/dropboxService";

import { dropboxService } from "../public/src/features/dropbox/services/dropboxService";

export const listDropboxes = () => dropboxService.list();
export const createDropbox = (
	...args: Parameters<typeof dropboxService.create>
) => dropboxService.create(...args);
export const updateDropbox = (
	...args: Parameters<typeof dropboxService.update>
) => dropboxService.update(...args);
export const deleteDropbox = (id: number) => dropboxService.remove(id);
export const listDropboxReceived = (id: number) => dropboxService.received(id);
export const getDropboxInfo = (token: string) => dropboxService.info(token);
export const uploadToDropbox = (
	...args: Parameters<typeof dropboxService.upload>
) => dropboxService.upload(...args);
export const cancelDropboxUpload = (token: string) =>
	dropboxService.cancel(token);
