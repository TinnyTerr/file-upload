import {
	MutationCache,
	QueryCache,
	QueryClient,
	QueryClientProvider,
} from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { ApiError } from "public/src/config/api";
import { ME_QUERY_KEY } from "public/src/features/auth/hooks/auth";
import { captureException } from "public/src/lib/sentry";

/** A 401 with this exact detail means the session itself is gone (expired,
 * revoked, signed out elsewhere) -- as opposed to, say, a wrong folder
 * password on a public page, which is also a 401 but must not bounce an
 * anonymous visitor to the login screen. */
function isSessionExpired(err: unknown): boolean {
	return (
		err instanceof ApiError &&
		err.status === 401 &&
		err.detail === "not authenticated"
	);
}

/** Server faults and network/runtime failures are worth reporting; a 4xx is
 * the API answering correctly (wrong password, missing file, quota). */
function report(err: unknown): void {
	if (err instanceof ApiError && err.status < 500) return;
	captureException(err);
}

export function QueryProvider({ children }: { children: ReactNode }) {
	const [client] = useState(() => {
		const qc: QueryClient = new QueryClient({
			queryCache: new QueryCache({
				onError: (err) => {
					report(err);
					// Only while a user was actually loaded -- otherwise every public
					// page's queries would race the `me` fetch's own 401 on first load.
					if (isSessionExpired(err) && qc.getQueryData(ME_QUERY_KEY)) {
						qc.setQueryData(ME_QUERY_KEY, null);
					}
				},
			}),
			mutationCache: new MutationCache({
				onError: (err) => {
					report(err);
					if (isSessionExpired(err) && qc.getQueryData(ME_QUERY_KEY)) {
						qc.setQueryData(ME_QUERY_KEY, null);
					}
				},
			}),
			defaultOptions: {
				queries: {
					staleTime: 15_000,
					refetchOnWindowFocus: false,
					retry: (failureCount, error) => {
						// Don't retry auth/permission/not-found errors.
						if (
							error instanceof ApiError &&
							[401, 403, 404, 413].includes(error.status)
						) {
							return false;
						}
						return failureCount < 2;
					},
				},
			},
		});
		return qc;
	});

	return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}
