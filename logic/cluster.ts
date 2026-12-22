export { clusterService } from "../public/src/features/cluster/services/clusterService";
export type * from "../public/src/features/cluster/types";

import { clusterService } from "../public/src/features/cluster/services/clusterService";

export const getClusterSelf = () => clusterService.self();
export const listClusterNodes = () => clusterService.listNodes();
export const linkClusterNode = (
	...args: Parameters<typeof clusterService.linkNode>
) => clusterService.linkNode(...args);
export const unlinkClusterNode = (nodeId: number) =>
	clusterService.unlinkNode(nodeId);
export const revealClusterToken = () => clusterService.revealToken();
export const rotateClusterToken = () => clusterService.rotateToken();
