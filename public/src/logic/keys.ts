export { keysService } from "../features/apikeys/services/keysService.ts";
export type * from "../features/apikeys/types.ts";

import { keysService } from "../features/apikeys/services/keysService.ts";

export const listApiKeys = () => keysService.list();
export const createApiKey = () => keysService.create();
export const deleteApiKey = (keyId: number) => keysService.delete(keyId);
export const resetApiKeyIp = (keyId: number, password: string) =>
	keysService.resetIp(keyId, password);
export const adminListApiKeys = () => keysService.adminList();
