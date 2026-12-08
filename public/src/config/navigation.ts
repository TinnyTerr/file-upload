import {
	BookText,
	Clapperboard,
	Download,
	HardDrive,
	KeyRound,
	type LucideIcon,
	Monitor,
	Network,
	ShieldCheck,
} from "lucide-react";
import type { FeatureFlag } from "./featureFlags";
import type { PermissionFlag } from "./permissions";

export interface NavItem {
	label: string;
	to: string;
	icon: LucideIcon;
	description: string;
	/** If set, item only shows when the current user has this permission. */
	requires?: PermissionFlag;
	/** If set, item only shows once this backend feature has been ported to server/. */
	feature?: FeatureFlag;
}

export const NAV_ITEMS: NavItem[] = [
	{
		label: "Drive",
		to: "/files",
		icon: HardDrive,
		description: "Browse, upload and share your folders and files",
		feature: "files",
	},
	{
		label: "Library",
		to: "/watch",
		icon: Clapperboard,
		description: "Browse and stream published media",
		feature: "media",
	},
	{
		label: "Watch TGT",
		to: "/w2g",
		icon: Monitor,
		description: "Watch media together all in sync",
		feature: "w2g",
	},
	{
		label: "Torrents",
		to: "/torrents",
		icon: Download,
		description: "Download torrents into your storage",
		requires: "can_use_torrents",
		feature: "torrents",
	},
	{
		label: "Keys",
		to: "/api-keys",
		icon: KeyRound,
		description: "Manage your API keys",
		requires: "can_use_api_keys",
		feature: "keys",
	},
	{
		label: "API",
		to: "/api-docs",
		icon: BookText,
		description: "Programmatic upload reference",
		requires: "can_use_api_keys",
	},
	{
		label: "Cluster",
		to: "/cluster",
		icon: Network,
		description: "Link nodes and manage cluster tokens",
		requires: "can_manage_cluster",
		feature: "cluster",
	},
	{
		label: "Admin",
		to: "/admin",
		icon: ShieldCheck,
		description: "Users, storage and audit controls",
		requires: "can_view_admin",
		feature: "admin",
	},
];
