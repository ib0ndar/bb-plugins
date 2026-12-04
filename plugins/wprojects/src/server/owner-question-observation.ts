import type {NativeQuestion} from './waiting';

/** The owner's pending questions in one thread: stock bb has blocking questions only (pending interactions). */
export interface OwnerQuestionRead {
  coverage:'complete'|'unavailable';
  prompts:readonly string[];
  question?:NativeQuestion;
}

/** One fresh read, no cache or polling; a failed read is explicit `unavailable` coverage, never an empty success. */
export async function readOwnerQuestions(read:()=>Promise<{prompts:readonly string[];question?:NativeQuestion}>):Promise<OwnerQuestionRead> {
  try { return {coverage:'complete',...await read()}; }
  catch { return {coverage:'unavailable',prompts:[]}; }
}
