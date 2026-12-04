import { buildDirectionModel, ownDisposition, nodeResultLine, type ModelNode, type ModelOptions, type PanelRow } from './direction-model';
import type { OwnerState } from './disposition';
export interface AgentNode { id: string; title: string; parentId: string | null; depth: number; role: 'direction' | 'subthread' | 'earlier'; state: OwnerState; pending: boolean; question?: string; counts: Record<OwnerState, number>; children: AgentNode[]; row: PanelRow }
const counts = (): Record<OwnerState, number> => ({needsYou:0,failed:0,working:0,ready:0,waiting:0,resolved:0});
export function buildAgentTree(coordinatorId: string, nodes: readonly ModelNode[], options: ModelOptions): AgentNode[] {
  const panel = buildDirectionModel(coordinatorId,nodes,options);
  const roots = [...panel.needsYou,...panel.failed,...panel.working,...panel.ready,...panel.quiet,...panel.waiting,...panel.resolved];
  const children = new Map<string, ModelNode[]>();
  for (const node of nodes) if (node.parentId) children.set(node.parentId,[...(children.get(node.parentId) ?? []),node]);
  const seen = new Set([coordinatorId]);
  function visit(n: ModelNode, depth: number, earlier: boolean): AgentNode | undefined {
    if (seen.has(n.id)) return;
    seen.add(n.id);
    const own = ownDisposition(n,{...options,coordinatorId});
    const below = (children.get(n.id) ?? []).flatMap(c => { const child=visit(c,depth+1,earlier); return child ? [child] : []; });
    const total=counts();
    for(const child of below){total[child.state]++;for(const state of Object.keys(total) as OwnerState[])total[state]+=child.counts[state];}
    return {id:n.id,title:n.title,parentId:n.parentId,depth,role:earlier?'earlier':depth===1?'direction':'subthread',state:own.state,pending:n.pending,question:n.nativeQuestion?.text ?? n.question,counts:total,children:below,
      row:{id:n.id,title:n.title,state:own.state,chips:own.chips,at:n.activityAt,running:0,helpers:[],openId:n.id,quiet:own.quiet,unread:n.unread,resultLine:nodeResultLine(n),...(earlier?{earlier:{role:'thread'}}:{})}};
  }
  return roots.flatMap(row=>{const n=nodes.find(n=>n.id===row.id);const root=n&&visit(n,1,!!row.earlier);return root?[root]:[];});
}
export const forcedOpen = (node: AgentNode) => node.counts.needsYou > 0;
export function visibleNodes(tree: readonly AgentNode[], expanded: ReadonlySet<string>): AgentNode[] {
  return tree.flatMap(node=>[node,...(forcedOpen(node)||expanded.has(node.id)?visibleNodes(node.children,expanded):[])]);
}
