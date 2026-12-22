import { Outlet, useMatch } from "react-router-dom";
import { cn } from "../../lib/cn";
import { Footer } from "./Footer";
import { Header } from "./Header";
import { ImpersonationBanner } from "./ImpersonationBanner";

/** Authenticated layout: minimalist top bar + routed content. */
export function AppShell() {
	const filesRoot = useMatch("/files");
	const filesFolder = useMatch("/files/:dirId");
	const isExplorer = filesRoot !== null || filesFolder !== null;

	return (
		<div
			className={cn(
				"flex flex-col",
				isExplorer ? "h-dvh overflow-hidden" : "min-h-dvh",
			)}
		>
			<ImpersonationBanner />
			<Header />
			<main
				className={cn(
					"w-full flex-1",
					isExplorer
						? "min-h-0"
						: "mx-auto max-w-6xl px-4 py-6 sm:px-6 lg:py-8",
				)}
			>
				<Outlet />
			</main>
			{!isExplorer && <Footer />}
		</div>
	);
}
