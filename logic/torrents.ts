export { torrentsService } from "../public/src/features/torrents/services/torrentsService";
export type * from "../public/src/features/torrents/types";

import { torrentsService } from "../public/src/features/torrents/services/torrentsService";

export const getTorrentConfig = () => torrentsService.config();
export const listTorrents = () => torrentsService.list();
export const addTorrent = (...args: Parameters<typeof torrentsService.add>) =>
	torrentsService.add(...args);
export const retryTorrent = (jobId: number) => torrentsService.retry(jobId);
export const removeTorrent = (jobId: number) => torrentsService.remove(jobId);
