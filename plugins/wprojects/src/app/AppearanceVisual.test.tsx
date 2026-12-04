// @vitest-environment jsdom
import {afterEach,expect,it,vi} from 'vitest';
import {cleanup,fireEvent,render} from '@testing-library/react';
import {AppearanceVisual} from './AppearanceVisual';
vi.mock('../bb-adapter-app',()=>({ProjectIcon:({name}:{name:string})=><span data-icon={name}/> }));
afterEach(cleanup);
it('falls back without a browser broken-image glyph and retries a replacement source',()=>{
 const error=vi.fn();const view=render(<AppearanceVisual visual={{kind:'image',data:'data:image/png;base64,AAAA'}} onImageError={error}/>);
 fireEvent.error(view.container.querySelector('img')!);expect(view.container.querySelector('img')).toBeNull();expect(view.container.querySelector('[data-icon=Folder]')).toBeTruthy();expect(error).toHaveBeenCalledOnce();
 view.rerender(<AppearanceVisual visual={{kind:'image',data:'data:image/png;base64,BBBB'}}/>);expect(view.container.querySelector('img')).toBeTruthy();
});
it('keeps the compact slot and an empty plain-chat fallback independent of status',()=>{
 const view=render(<AppearanceVisual size={16} fallback="" visual={{kind:'image',data:'data:image/png;base64,AAAA'}}/>);
 expect((view.container.firstChild as HTMLElement).style.width).toBe('16px');fireEvent.error(view.container.querySelector('img')!);expect(view.container.textContent).toBe('');expect(view.container.querySelector('[data-icon]')).toBeNull();
});
