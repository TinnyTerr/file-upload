import { EventBus } from "./cluster/eventBus.ts";
import { ClusterEventWriter } from "./cluster/eventStore.ts";
import { HaltRegistry } from "./cluster/halt.ts";
import type { Settings } from "./config.ts";
import type { Db } from "./db/types.ts";
import {
	type BetterAuthInstance,
	createBetterAuth,
} from "./security/betterAuth.ts";
import { LockoutPolicy } from "./security/lockout.ts";
import { SessionManager } from "./security/sessions.ts";
import { StorageAvailability } from "./storage/availability.ts";
import { WatchRoomManager } from "./watch/rooms.ts";

export interface AppState {
	settings: Settings;
	db: Db;
	sessionManager: SessionManager;
	betterAuth: BetterAuthInstance;
	lockout: LockoutPolicy;
	/** Mutable copy of the cluster token -- distinct from settings.clusterToken
	 * because POST /cluster/token/rotate must update it in-place for the
	 * lifetime of the process (mirrors app/deps.py's AppState.cluster_token). */
	clusterToken: string;
	eventBus: EventBus;
	eventWriter: ClusterEventWriter;
	haltRegistry: HaltRegistry;
	watchRooms: WatchRoomManager;
	storageAvailability: StorageAvailability;
	shuttingDown: boolean;
}

export function createAppState(settings: Settings, db: Db): AppState {
	const secure = settings.appEnv !== "dev";
	const eventBus = new EventBus(settings);
	const eventWriter = new ClusterEventWriter(db);
	// Locally-originated events persist synchronously (see eventWriter.write):
	// once an event is visible to a subscriber or a polling peer it must
	// already be durable, and it must not re-use a sequence number this node
	// emitted before its last restart.
	eventBus.setPersistHook((event) => eventWriter.write(event));
	eventBus.seedSeq(
		db.get<{ max_seq: number | null }>(
			"SELECT MAX(origin_seq) AS max_seq FROM cluster_events WHERE origin_node_id = $nodeId",
			{ $nodeId: settings.nodeId },
		)?.max_seq ?? 0,
	);
	const state = {
		settings,
		db,
		sessionManager: new SessionManager(settings.secretKey, secure),
		lockout: new LockoutPolicy(),
		clusterToken: settings.clusterToken,
		eventBus,
		eventWriter,
		haltRegistry: new HaltRegistry(),
		watchRooms: new WatchRoomManager(),
		storageAvailability: new StorageAvailability(),
		shuttingDown: false,
	} as AppState;
	state.betterAuth = createBetterAuth(state);
	return state;
}
