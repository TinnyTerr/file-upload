export { adminService } from "../public/src/features/admin/services/adminService";
export { connectionService } from "../public/src/features/admin/services/connectionService";
export type * from "../public/src/features/admin/types";

import { adminService } from "../public/src/features/admin/services/adminService";

export const getDiskStats = () => adminService.diskStats();
export const getAdminStorage = () => adminService.storage();
export const setStorageCap = (bytes: number) =>
	adminService.setStorageCap(bytes);
export const listAdminFiles = () => adminService.files();
export const listAdminDirectories = () => adminService.directories();
export const archiveFile = (id: number) => adminService.archiveFile(id);
export const unarchiveFile = (id: number) => adminService.unarchiveFile(id);
export const listUsers = () => adminService.users();
export const createUser = (
	...args: Parameters<typeof adminService.createUser>
) => adminService.createUser(...args);
export const updateUser = (
	...args: Parameters<typeof adminService.updateUser>
) => adminService.updateUser(...args);
export const deleteUser = (id: number) => adminService.deleteUser(id);
export const setUserPermissions = (
	...args: Parameters<typeof adminService.setPermissions>
) => adminService.setPermissions(...args);
export const listInvites = () => adminService.invites();
export const createInvite = (
	...args: Parameters<typeof adminService.createInvite>
) => adminService.createInvite(...args);
export const deleteInvite = (id: number) => adminService.deleteInvite(id);
export const listAdminKeys = () => adminService.keys();
export const getAuditLogs = (...args: Parameters<typeof adminService.audit>) =>
	adminService.audit(...args);
export const getClusterAuditLogs = (
	...args: Parameters<typeof adminService.clusterAudit>
) => adminService.clusterAudit(...args);
export const getBackendLogs = (
	...args: Parameters<typeof adminService.backendLogs>
) => adminService.backendLogs(...args);
export const restartWorkers = () => adminService.restartWorkers();
export const runLifecycleJob = (
	...args: Parameters<typeof adminService.runLifecycle>
) => adminService.runLifecycle(...args);
export const getTorrentHostStatus = () => adminService.torrentStatus();
export const listAdminTorrents = () => adminService.torrents();
export const setDebridSettings = (
	...args: Parameters<typeof adminService.setDebrid>
) => adminService.setDebrid(...args);
export const setSeedingSettings = (
	...args: Parameters<typeof adminService.setSeeding>
) => adminService.setSeeding(...args);
export const previewBulkAction = (
	...args: Parameters<typeof adminService.bulkPreview>
) => adminService.bulkPreview(...args);
export const runBulkAction = (
	...args: Parameters<typeof adminService.bulkRun>
) => adminService.bulkRun(...args);
