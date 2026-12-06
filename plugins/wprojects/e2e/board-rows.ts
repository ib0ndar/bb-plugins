import type {Locator} from 'playwright';

/** Rows in a board group. A collapsed group renders no rows, which would read as 0: open it for the count and
 * collapse it again, so the owner's collapse state is left as found (review thr_6typmc32kt, advisory 2). */
export async function groupRows(group:Locator):Promise<number>{
  if(!await group.count())return 0;
  const head=group.locator('[data-group-heading]').first();
  const collapsed=await head.count()&&await head.getAttribute('aria-expanded')==='false';
  if(collapsed){await head.click();await group.locator('[data-group-heading][aria-expanded="true"]').first().waitFor({timeout:5000});}
  try{return await group.getByTestId('thread-card').count();}
  finally{if(collapsed)await head.click();}
}
