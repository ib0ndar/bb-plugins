import {expect,it} from 'vitest';
import {readStatus} from './read-status';
it.each(['sweep','state','report'] as const)('%s explains that the board was not read',view=>{
 expect(readStatus(view).tasksBoard).toMatchObject({status:'unavailable',counts:null,reason:'tasks-board-not-read-in-this-view'});
 expect(readStatus(view).tasksBoard.inspect).toContain('wprojects_sweep section tasksBoard');
});
