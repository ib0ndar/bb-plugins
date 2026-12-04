/** Compatibility mapping until the SDK supplies a native thread href builder. */
export function threadHref(projectId:string,threadId:string):string {
 const thread=encodeURIComponent(threadId);
 return projectId==='proj_personal' ? `/threads/${thread}` : `/projects/${encodeURIComponent(projectId)}/threads/${thread}`;
}
