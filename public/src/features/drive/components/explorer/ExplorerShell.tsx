import type { ReactNode } from "react";
import {
	Sheet,
	SheetContent,
	SheetDescription,
	SheetTitle,
} from "../../../../components/ui/sheet";

/**
 * Single-pane Drive layout: address bar + command bar + full-width file list +
 * status bar, with a slide-over Sheet for item details.
 */
export function ExplorerShell({
	addressBar,
	commandBar,
	main,
	details,
	statusBar,
	detailsOpen,
	onDetailsOpenChange,
}: {
	addressBar: ReactNode;
	commandBar: ReactNode;
	main: ReactNode;
	details: ReactNode;
	statusBar: ReactNode;
	detailsOpen: boolean;
	onDetailsOpenChange: (open: boolean) => void;
}) {
	return (
		<div className="flex h-[calc(100dvh-3rem)] flex-col overflow-hidden bg-background">
			{addressBar}
			{commandBar}
			<div id="main" className="min-h-0 min-w-0 flex-1">
				{main}
			</div>
			{statusBar}

			<Sheet open={detailsOpen} onOpenChange={onDetailsOpenChange}>
				<SheetContent side="right" className="p-0">
					<SheetTitle className="sr-only">Details</SheetTitle>
					<SheetDescription className="sr-only">
						Selected item details
					</SheetDescription>
					{details}
				</SheetContent>
			</Sheet>
		</div>
	);
}
