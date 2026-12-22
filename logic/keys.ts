export { keysService } from "../public/src/features/apikeys/services/keysService";
export type * from "../public/src/features/apikeys/types";

import { keysService } from "../public/src/features/apikeys/services/keysService";

export const listApiKeys = () => keysService.list();
export const createApiKey = () => keysService.create();
export const deleteApiKey = (keyId: number) => keysService.delete(keyId);
export const resetApiKeyIp = (keyId: number, password: string) =>
	keysService.resetIp(keyId, password);
export const adminListApiKeys = () => keysService.adminList();
