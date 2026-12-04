import { t } from './strings';
/** Unknown resolution is a neutral data notice, never an execution state. */
export function resolutionMessage(marks:{status:string;unavailable?:readonly string[]},id:string,closed=false) {
  const failed=marks.unavailable?marks.unavailable.includes(id):marks.status === "error";
  return t(closed?(failed?"resolution.unavailable.closed":"resolution.checking.closed"):(failed?"resolution.unavailable":"resolution.checking"));
}

