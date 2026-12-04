import { z } from 'zod';

const native = z.object({payload:z.object({kind:z.literal('user_question'),questions:z.array(z.object({prompt:z.string()}))})});
const codex = z.object({
  origin:z.object({kind:z.literal('plugin'),pluginId:z.literal('provider-codex'),rendererId:z.literal('async-question')}),
  payload:z.object({kind:z.literal('plugin'),data:z.object({questions:z.array(z.object({title:z.string()}))})}),
});
/** Read full pending owner prompts through existing native interaction formats. */
export function nativeOwnerPrompts(request:unknown):string[] {
  const form=native.safeParse(request);
  if(form.success)return form.data.payload.questions.map(q=>q.prompt);
  const async=codex.safeParse(request);
  return async.success?async.data.payload.data.questions.map(q=>q.title):[];
}
