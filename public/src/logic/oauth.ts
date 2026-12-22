export {
	type AuthorizeParams,
	oauthService,
} from "../features/oauth/services/oauthService.ts";
export type * from "../features/oauth/types.ts";

import {
	type AuthorizeParams,
	oauthService,
} from "../features/oauth/services/oauthService.ts";

export const listOAuthApps = () => oauthService.listApps();
export const createOAuthApp = (
	...args: Parameters<typeof oauthService.createApp>
) => oauthService.createApp(...args);
export const deleteOAuthApp = (clientId: string) =>
	oauthService.deleteApp(clientId);
export const getOAuthConsentInfo = (params: AuthorizeParams) =>
	oauthService.consentInfo(params);
export const decideOAuthConsent = (params: AuthorizeParams, approve: boolean) =>
	oauthService.decide(params, approve);
export const listOAuthAuthorizations = () => oauthService.listAuthorizations();
export const revokeOAuthAuthorization = (clientId: string) =>
	oauthService.revokeAuthorization(clientId);
