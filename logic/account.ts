import { accountService } from "../public/src/features/account/services/accountService";
import { mfaService } from "../public/src/features/account/services/mfaService";

export { accountService } from "../public/src/features/account/services/accountService";
export {
	type ConnectedAccount,
	type MfaCredential,
	type MfaOverview,
	mfaService,
} from "../public/src/features/account/services/mfaService";
export type { CurrentUser } from "../public/src/features/account/types";

export const getMe = () => accountService.me();
export const changeCredentials = (
	body: Parameters<typeof accountService.changeCredentials>[0],
) => accountService.changeCredentials(body);
export const updateEmail = (
	body: Parameters<typeof accountService.updateEmail>[0],
) => accountService.updateEmail(body);
export const uploadAvatar = (blob: Blob) => accountService.uploadAvatar(blob);
export const deleteAvatar = () => accountService.deleteAvatar();
export const resetAccount = (
	opts: Parameters<typeof accountService.resetAccount>[0],
) => accountService.resetAccount(opts);
export const deleteAccount = (
	opts: Parameters<typeof accountService.deleteAccount>[0],
) => accountService.deleteAccount(opts);
export const getMfaOverview = () => mfaService.overview();
export const listMfaCredentials = () => mfaService.list();
export const removeMfaCredential = (id: string, currentPassword?: string) =>
	mfaService.remove(id, currentPassword);
