/** Registers `/sw.js` (public/sw.js): an offline / server-unreachable
 * fallback for page navigations. Failure (plain http on a non-localhost
 * origin, a webview without service workers) just leaves the browser's own
 * error page. */
export function registerServiceWorker(): void {
	if (!("serviceWorker" in navigator)) return;
	window.addEventListener("load", () => {
		navigator.serviceWorker.register("/sw.js").catch(() => {});
	});
}
