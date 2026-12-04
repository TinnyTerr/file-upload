import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router-dom";
import { RootErrorBoundary } from "public/src/components/layout/RootErrorBoundary";
import { TooltipProvider } from "public/src/components/ui/tooltip";
import { AuthProvider } from "public/src/features/auth/hooks/auth";
import { RevealedKeyProvider } from "public/src/features/drive/hooks/useRevealedKeys";
import { UploadProvider } from "public/src/features/files/hooks/useUpload";
import { present } from "public/src/lib/present";
import { initSentry } from "public/src/lib/sentry";
import { registerServiceWorker } from "public/src/lib/serviceWorker";
import { DialogProvider } from "public/src/providers/DialogProvider";
import { QueryProvider } from "public/src/providers/QueryProvider";
import { ThemeProvider } from "public/src/providers/ThemeProvider";
import { ToastProvider } from "public/src/providers/ToastProvider";
import App from "./App";
import "./index.css";

initSentry();
registerServiceWorker();

// Apply saved theme before first paint (avoids FOUC). `ThemeProvider` is the
// ongoing reactive owner once mounted; this only has to get the very first
// frame right, so it duplicates rather than imports that logic.
(function applyTheme() {
	const saved = localStorage.getItem("fu_theme") ?? "system";
	const dark =
		saved === "dark" ||
		(saved !== "light" &&
			window.matchMedia("(prefers-color-scheme: dark)").matches);
	const root = document.documentElement;
	root.classList.remove("light", "dark");
	root.classList.add(dark ? "dark" : "light");
})();

createRoot(present(document.getElementById("root"))).render(
	<StrictMode>
		{/* Outermost on purpose: a provider that throws while mounting must still
		    reach a rendered error page, not a blank document. */}
		<RootErrorBoundary>
			<ThemeProvider>
				<QueryProvider>
					<AuthProvider>
						<TooltipProvider delayDuration={200}>
							<DialogProvider>
								<UploadProvider>
									{/* Above the router on purpose: a revealed key must survive the
									    refetch, the navigation and the reload that the mutation
									    producing it can trigger. */}
									<RevealedKeyProvider>
										<BrowserRouter>
											<App />
										</BrowserRouter>
										<ToastProvider />
									</RevealedKeyProvider>
								</UploadProvider>
							</DialogProvider>
						</TooltipProvider>
					</AuthProvider>
				</QueryProvider>
			</ThemeProvider>
		</RootErrorBoundary>
	</StrictMode>,
);
