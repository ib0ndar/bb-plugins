export interface SignalStep {event:string;kind:string;host:number;publishes:number}
/** A quiet native mutation needs both host delivery and an emitted state round. */
export function missingDelivery(steps:readonly SignalStep[],kinds:Record<string,number>){
 const expected:Record<string,number>={};
 for(const step of steps)expected[step.kind]=(expected[step.kind]??0)+step.host;
 return steps.filter(step=>step.host<1||step.publishes<1||(kinds[step.kind]??0)<expected[step.kind]!);
}
const kindByEvent:Record<string,string>={
 'thread.created':'created','thread.active':'active','thread.idle':'idle','thread.failed':'failed',
 'thread.archived':'archived','thread.unarchived':'unarchived','thread.deleted':'deleted',
 'experimental_thread.parentChanged':'parent','message.queued':'queued','message.dispatched':'dispatched','message.cancelled':'cancelled',
 'interaction.pending':'interaction','thread:changed/interactions-changed':'interaction',
 'thread:changed/title-changed':'title','thread:changed/environment-changed':'environment',
};
/** Compare all observed events, including ancillary active/idle turns between steps.
 * A missing input cannot be masked by another turn of the same kind. */
export function missingKindInputs(host:readonly string[],actual:Record<string,number>,suppressed?:SignalStep){
 const expected:Record<string,number>={};
 for(const event of host){const kind=kindByEvent[event];if(kind)expected[kind]=(expected[kind]??0)+1;}
 if(suppressed)expected[suppressed.kind]=(expected[suppressed.kind]??0)-suppressed.host;
 return Object.entries(expected).filter(([kind,n])=>(actual[kind]??0)!==n).map(([kind,expected])=>({kind,expected,actual:actual[kind]??0}));
}
