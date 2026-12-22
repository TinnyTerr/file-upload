export {
	type CreateRoomResponse,
	watchService,
} from "../features/watch/services/watchService.ts";
export type * from "../features/watch/types.ts";

import { watchService } from "../features/watch/services/watchService.ts";
import type { WatchControlMode } from "../features/watch/types.ts";

export const getWatchCapabilities = () => watchService.capabilities();
export const listWatchRooms = () => watchService.listRooms();
export const createWatchRoom = (controlMode: WatchControlMode = "host") =>
	watchService.createRoom(controlMode);
