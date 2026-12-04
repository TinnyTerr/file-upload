import type { PermissionFlag } from "public/src/config/permissions";

export type Role = "master" | "user";

/** Shape returned by GET /account/me. */
export interface CurrentUser extends Record<PermissionFlag, boolean> {
	id: number;
	username: string;
	email?: string | null;
	email_verified?: boolean;
	email_managed_by_oauth?: boolean;
	has_password?: boolean;
	oauth_providers?: string[];
	discord_enabled?: boolean;
	role: Role;
	has_avatar: boolean;
	quota_bytes: number;
	max_file_bytes: number;
	used_bytes: number;
	must_change_credentials?: boolean;
}
