export {
	type CreateRoomResponse,
	watchService,
} from "../public/src/features/watch/services/watchService";
export type * from "../public/src/features/watch/types";

import { watchService } from "../public/src/features/watch/services/watchService";
import type { WatchControlMode } from "../public/src/features/watch/types";

export const getWatchCapabilities = () => watchService.capabilities();
export const listWatchRooms = () => watchService.listRooms();
export const createWatchRoom = (controlMode: WatchControlMode = "host") =>
	watchService.createRoom(controlMode);
