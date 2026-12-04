import type {ServerAdapter} from '../types';
import type {Outcomes} from './outcomes';
import type {WorkOutcomePort} from './work-outcome-port';

/** Presentation readers only. Authority keeps the canonical work port. */
export function displayWorkPort(a:ServerAdapter,outcomes:Outcomes):WorkOutcomePort|undefined {
 const port=a.workOutcomes;
 if(!port||!a.displayOutcomeHost)return port;
 return {
  latestWorkOutcome:async(projectId,id)=>outcomes.latestWorkOutcome(projectId,id,await a.displayOutcomeHost!(id)),
  hasAnyOutcome:(projectId,id)=>port.hasAnyOutcome(projectId,id),
  readOutcome:(projectId,id)=>port.readOutcome(projectId,id),
  latestTerminal:(projectId,id)=>port.latestTerminal(projectId,id),
 };
}
