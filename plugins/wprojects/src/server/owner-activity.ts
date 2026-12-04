/** Content-free native facts; absence means unknown and fails open. */
export interface OwnerActivity { queuedOwner:boolean; runningOwner:boolean; lastOwnerTerminalAt?:number }
export interface OwnerActivityEvent { seq:number; createdAt:number; type:string; turnId?:string; requestId?:string; owner?:boolean }
export function ownerActivityFromEvents(queuedOwner:boolean, rows:readonly OwnerActivityEvent[]):OwnerActivity|undefined {
    const events=[...rows].sort((a,b)=>a.seq-b.seq);
    const requests=new Map(events.filter(e=>e.type==='client/turn/requested').map(e=>[e.requestId,e.owner]));
    const starts=events.filter(e=>e.type==='turn/started');
    const newest=starts.at(-1);
    const latestTurnId=events.filter(e=>e.turnId).at(-1)?.turnId;
    if(!newest) return latestTurnId ? undefined : {queuedOwner,runningOwner:false};
    // Only missing ownership of the newest turn invalidates the running fact.
    if(latestTurnId!==newest.turnId)return undefined;
    let lastOwnerTerminalAt:number|undefined, runningOwner=false;
    for(let i=starts.length-1;i>=0;i--){
        const start=starts[i]!;
        const accepted=events.find(e=>e.type==='turn/input/accepted'&&e.turnId===start.turnId);
        if(!accepted || !requests.has(accepted.requestId)){
            if(start===newest)return undefined;
            // The bounded page may cut any part of an older turn. It cannot
            // establish a quiet deadline, but does not erase newer proven facts.
            continue;
        }
        const nextStart=starts[i+1]?.seq??Infinity;
        const terminal=events.find(e=>e.seq>start.seq&&e.seq<nextStart&&
            (e.type==='turn/completed'||e.type==='system/thread/interrupted')&&
            (e.turnId===start.turnId||e.type==='system/thread/interrupted'&&!e.turnId));
        if(requests.get(accepted.requestId)){
            if(terminal && lastOwnerTerminalAt===undefined)lastOwnerTerminalAt=terminal.createdAt;
            else if(!terminal && start===newest)runningOwner=true;
        }
    }
    return {queuedOwner,runningOwner,...(lastOwnerTerminalAt==null?{}:{lastOwnerTerminalAt})};
}
