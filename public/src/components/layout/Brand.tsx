import { Boxes } from "lucide-react";
import { cn } from "../../lib/cn";

/** App wordmark + logo. */
export function Brand({
	collapsed,
	className,
}: {
	collapsed?: boolean;
	className?: string;
}) {
	return (
		<div className={cn("flex items-center gap-2.5", className)}>
			<div className="flex size-8 shrink-0 items-center justify-center rounded-sm border border-border bg-primary text-primary-foreground">
				<Boxes className="size-4" />
			</div>
			{!collapsed && (
				<div className="flex items-baseline gap-1.5 leading-none">
					<span className="text-sm font-semibold tracking-tight">Oxymoron</span>
					<span className="text-[11px] text-muted-foreground">(for files)</span>
				</div>
			)}
		</div>
	);
}
