// @vitest-environment jsdom
import {afterEach,expect,it,vi} from 'vitest';
import {cleanup,fireEvent,render,screen} from '@testing-library/react';
import {threadRowButton} from './open-thread';
afterEach(()=>{cleanup();vi.restoreAllMocks();});
const mouse=(node:HTMLElement,type:string,button:number,extra={})=>{const event=new MouseEvent(type,{bubbles:true,cancelable:true,button,...extra});fireEvent(node,event);return event;};
it('opens one browser tab from the host href without opening in place',()=>{
 const browser=vi.spyOn(window,'open').mockReturnValue(null);
 const open=vi.fn();render(<button {...threadRowButton(open,'/host-owned-route')}><span>Row</span></button>);
 const row=screen.getByText('Row');
 expect(mouse(row,'mousedown',1).defaultPrevented).toBe(true);expect(open).not.toHaveBeenCalled();
 expect(mouse(row,'auxclick',1,{ctrlKey:true,metaKey:true}).defaultPrevented).toBe(true);
 expect(browser).toHaveBeenCalledExactlyOnceWith('/host-owned-route','_blank','noopener,noreferrer');expect(open).not.toHaveBeenCalled();
});
it('ignores other auxiliary buttons and leaves their defaults alone',()=>{
 const browser=vi.spyOn(window,'open').mockReturnValue(null);
 const open=vi.fn();render(<button {...threadRowButton(open,'/host-owned-route')}>Row</button>);
 for(const button of [0,2]){expect(mouse(screen.getByText('Row'),'mousedown',button).defaultPrevented).toBe(false);expect(mouse(screen.getByText('Row'),'auxclick',button).defaultPrevented).toBe(false);}
 expect(open).not.toHaveBeenCalled();expect(browser).not.toHaveBeenCalled();
});
it('ignores bubbled inner controls and sibling actions',()=>{
 const browser=vi.spyOn(window,'open').mockReturnValue(null);
 const open=vi.fn();render(<div><button {...threadRowButton(open,'/host-owned-route')}>Row<span role="button">Inner action</span></button><button>Resolve</button><button>…</button></div>);
 for(const name of ['Inner action','Resolve','…']){mouse(screen.getByText(name),'mousedown',1);mouse(screen.getByText(name),'auxclick',1);}
 expect(open).not.toHaveBeenCalled();expect(browser).not.toHaveBeenCalled();
});

it.each([{ctrlKey:true},{metaKey:true}])('opens modified click and Enter in browser tabs: %j',modifiers=>{
 const browser=vi.spyOn(window,'open').mockReturnValue(null),open=vi.fn();render(<button {...threadRowButton(open,'/host-owned-route')}>Row</button>);
 const row=screen.getByText('Row');expect(mouse(row,'click',0,modifiers).defaultPrevented).toBe(true);
 fireEvent.keyDown(row,{key:'Enter',...modifiers});fireEvent.keyDown(row,{key:'Enter',repeat:true,...modifiers});
 expect(browser).toHaveBeenCalledTimes(2);expect(open).not.toHaveBeenCalled();
});
it('reports unavailable href without falling back to current navigation',()=>{
 const browser=vi.spyOn(window,'open').mockReturnValue(null),open=vi.fn(),error=vi.fn();render(<button {...threadRowButton(open,undefined,error)}>Row</button>);
 mouse(screen.getByText('Row'),'auxclick',1);expect(error).toHaveBeenCalledOnce();expect(browser).not.toHaveBeenCalled();expect(open).not.toHaveBeenCalled();
});
