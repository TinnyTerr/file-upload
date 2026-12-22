export { clusterService } from "../features/cluster/services/clusterService.ts";
export type * from "../features/cluster/types.ts";

import { clusterService } from "../features/cluster/services/clusterService.ts";

export const getClusterSelf = () => clusterService.self();
export const listClusterNodes = () => clusterService.listNodes();
export const linkClusterNode = (
	...args: Parameters<typeof clusterService.linkNode>
) => clusterService.linkNode(...args);
export const unlinkClusterNode = (nodeId: number) =>
	clusterService.unlinkNode(nodeId);
export const revealClusterToken = () => clusterService.revealToken();
export const rotateClusterToken = () => clusterService.rotateToken();
