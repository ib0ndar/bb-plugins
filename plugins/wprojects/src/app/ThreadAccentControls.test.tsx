// @vitest-environment jsdom
import {render,screen,fireEvent,cleanup} from '@testing-library/react';
import {afterEach,expect,it,vi} from 'vitest';
vi.mock('../bb-adapter-app',()=>({useAppearanceProjectId:()=>null,useProjectPresentation:()=>undefined}));
import {ThreadAccentControls} from './ThreadAccentControls';
afterEach(cleanup);
it('offers native inheritance, neutral and all twelve palette choices with a scoped preview',()=>{
 const change=vi.fn();const view=render(<ThreadAccentControls threadId="thr_one" accent="plum" onChange={change}/>);
 expect(screen.getByRole('option',{name:'Default'})).toBeTruthy();
 expect(screen.getAllByRole('radio')).toHaveLength(12);
 expect(view.container.querySelector('[data-wp-accent]')).not.toBeNull();
 fireEvent.change(screen.getByLabelText('Accent colour'),{target:{value:'neutral'}});expect(change).toHaveBeenLastCalledWith('neutral');
 fireEvent.change(screen.getByLabelText('Accent colour'),{target:{value:'inherit'}});expect(change).toHaveBeenLastCalledWith(undefined);
 fireEvent.click(screen.getByLabelText('cyan'));expect(change).toHaveBeenLastCalledWith('cyan');
 view.rerender(<ThreadAccentControls threadId="thr_one" accent="neutral" onChange={change}/>);expect(view.container.querySelector('[data-wp-accent]')).toBeNull();
});
