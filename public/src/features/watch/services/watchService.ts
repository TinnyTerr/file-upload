import { api } from "../../../config/api";
import type {
	WatchCapabilities,
	WatchControlMode,
	WatchRoomSummary,
} from "../types";

export interface CreateRoomResponse {
	code: string;
	control_mode: WatchControlMode;
}

export const watchService = {
	capabilities: () => api.get<WatchCapabilities>("/w2g/capabilities"),

	listRooms: () =>
		api.get<{ rooms: WatchRoomSummary[] }>("/w2g/rooms").then((r) => r.rooms),

	createRoom: (controlMode: WatchControlMode = "host") =>
		api.post<CreateRoomResponse>("/w2g/rooms", {
			json: { control_mode: controlMode },
		}),
};
