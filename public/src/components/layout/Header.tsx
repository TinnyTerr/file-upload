import { Search } from "lucide-react";
import { useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { NAV_ITEMS } from "../../config/navigation";
import { UploadStatusIndicator } from "../../features/files/components/UploadStatusIndicator";
import { Button } from "../ui/button";
import { Brand } from "./Brand";
import { CommandMenu } from "./CommandMenu";
import { UserMenu } from "./UserMenu";

export function Header() {
	const [cmdOpen, setCmdOpen] = useState(false);
	const { pathname } = useLocation();
	const current = NAV_ITEMS.find((item) => pathname.startsWith(item.to));

	return (
		<>
			<header className="sticky top-0 z-30 flex h-12 shrink-0 items-center justify-between gap-3 border-b border-border bg-background px-4">
				<div className="flex min-w-0 items-center gap-3">
					<Link
						to="/files"
						className="rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
					>
						<Brand />
					</Link>
					{current && (
						<span className="hidden border-l border-border pl-3 text-xs font-medium text-muted-foreground sm:inline">
							{current.label}
						</span>
					)}
				</div>

				<div className="flex items-center gap-2">
					<Button
						variant="outline"
						size="sm"
						onClick={() => setCmdOpen(true)}
						className="h-8 gap-2 px-2.5 text-xs text-muted-foreground hover:text-foreground"
						aria-label="Open quick switcher"
					>
						<Search className="size-3.5" />
						<span className="hidden sm:inline">Switch…</span>
						<kbd className="hidden rounded-sm border border-border bg-secondary px-1 font-mono text-[10px] sm:inline">
							⌘K
						</kbd>
					</Button>
					<UploadStatusIndicator />
					<UserMenu />
				</div>
			</header>

			<CommandMenu open={cmdOpen} onOpenChange={setCmdOpen} />
		</>
	);
}
