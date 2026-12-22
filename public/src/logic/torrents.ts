export { torrentsService } from "../features/torrents/services/torrentsService.ts";
export type * from "../features/torrents/types.ts";

import { torrentsService } from "../features/torrents/services/torrentsService.ts";

export const getTorrentConfig = () => torrentsService.config();
export const listTorrents = () => torrentsService.list();
export const addTorrent = (...args: Parameters<typeof torrentsService.add>) =>
	torrentsService.add(...args);
export const retryTorrent = (jobId: number) => torrentsService.retry(jobId);
export const removeTorrent = (jobId: number) => torrentsService.remove(jobId);
