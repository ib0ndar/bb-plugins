import {expect,it} from 'vitest';
import {threadHref} from './thread-href';
// Core convention: bb-core/packages/client-core/src/routes/route-paths.ts:199-203;
// personal ID: packages/domain/src/project.ts:3 (checked 2026-11-12).
it('matches core project and personal thread routes',()=>{
 expect(threadHref('proj_test','thr_test')).toBe('/projects/proj_test/threads/thr_test');
 expect(threadHref('proj_personal','thr_test')).toBe('/threads/thr_test');
});
it('encodes each route ID as one path segment',()=>{
 expect(threadHref('project /?#','thread /?#')).toBe('/projects/project%20%2F%3F%23/threads/thread%20%2F%3F%23');
});
