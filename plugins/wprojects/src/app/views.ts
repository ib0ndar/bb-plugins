import type {AgentNode} from '../server/agent-tree';
export type ViewSettings = {layout:'tree'|'table';grouping:'grouped'|'tags'|'tabs'};
export function parseViewSettings(values?:Readonly<Record<string,unknown>>):ViewSettings {
 return {layout:values?.viewLayout==='table'?'table':'tree',grouping:values?.viewGrouping==='tags'||values?.viewGrouping==='tabs'?values.viewGrouping:'grouped'};
}
export const urgency=['needsYou','failed','working','ready','waiting','resolved'] as const;
export type ViewTab = 'all'|typeof urgency[number];
export const flatten=(node:AgentNode):AgentNode[]=>[node,...node.children.flatMap(flatten)];
const compare=(a:AgentNode,b:AgentNode)=>urgency.indexOf(a.state)-urgency.indexOf(b.state)||b.row.at-a.row.at||a.id.localeCompare(b.id);
export function arrangeTree(tree:readonly AgentNode[],{tab='all',flat=false}:{tab?:ViewTab;flat?:boolean}={}) {
 const dimmed=new Set<string>();
 const counts=Object.fromEntries(urgency.map(s=>[s,tree.flatMap(flatten).filter(n=>n.state===s).length])) as Record<typeof urgency[number],number>;
 function visit(nodes:readonly AgentNode[]):AgentNode[]{return [...nodes].sort(compare).flatMap(node=>{
  const children=visit(node.children);const match=tab==='all'||node.state===tab;
  if(!match&&!children.length)return [];
  if(!match)dimmed.add(node.id);
  return [{...node,children}];
 });}
 const roots=visit(tree);
 const rows=tree.flatMap(flatten).filter(n=>!flat||n.state!=='resolved').sort(compare);
 const paths=new Map<string,string>();
 function pathsOf(nodes:readonly AgentNode[],ancestors:string[]=[]){for(const n of nodes){paths.set(n.id,ancestors.join(' › '));pathsOf(n.children,[...ancestors,n.title]);}}
 pathsOf(tree);
 return {roots:flat?rows.map(n=>({...n,depth:1,children:[]})):roots,dimmed,counts,paths};
}
