import type { Database } from "bun:sqlite";

export type SqlParams = Record<
	string,
	string | number | bigint | boolean | null | Buffer
>;

export interface Row {
	[column: string]: unknown;
}

/**
 * Engine-agnostic DB contract. bun:sqlite is the only adapter today
 * (see sqlite.ts); `raw` exposes the underlying bun:sqlite Database for
 * Better Auth's native SQLite adapter.
 */
export interface Db {
	readonly raw: Database;
	run(sql: string, params?: SqlParams): void;
	get<T = Row>(sql: string, params?: SqlParams): T | undefined;
	all<T = Row>(sql: string, params?: SqlParams): T[];
	transaction<T>(fn: () => T): T;
	close(): void;
}
