import { authService } from "../public/src/features/auth/services/authService";

export {
	hasPermission,
	PERMISSION_FLAGS,
	PERMISSION_META,
	type PermissionFlag,
	type PermissionMeta,
} from "../public/src/config/permissions";
export {
	authService,
	isMfaRequired,
	type LoginResponse,
	type MfaRequiredResponse,
	type SessionResponse,
	type VerifiedInvite,
} from "../public/src/features/auth/services/authService";
export { authClient } from "../public/src/lib/authClient";

export const getAuthConfig = () => authService.config();
export const verifyInvite = (code: string) => authService.verifyInvite(code);
export const registerWithInvite = (
	body: Parameters<typeof authService.registerWithInvite>[0],
) => authService.registerWithInvite(body);
export const login = (identifier: string, password: string) =>
	authService.login(identifier, password);
export const verifyTotp = (code: string) => authService.verifyTotp(code);
export const loginWithPasskey = () => authService.loginWithPasskey();
export const logout = () => authService.logout();
