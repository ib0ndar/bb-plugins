// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
const fixture=vi.hoisted(()=>({agents:undefined as Record<string,number>|undefined,error:''}));
vi.mock('../bb-adapter-app',()=>({ProjectIcon:()=>null,useNativeChatOpen:()=>({project:vi.fn()}),useShellRpc:()=>vi.fn(),useShellData:()=>({error:fixture.error,refresh:vi.fn(),data:{projects:[{id:'proj_one',name:'Atlas',enabled:true,coordinatorStatus:'ready',coordinatorId:'thr_coord',presentation:{icon:'Folder',color:'stone'},agents:fixture.agents}],preferences:{pinned:[],order:[]}}})}));
vi.mock('./AppearanceVisual',()=>({AppearanceVisual:()=>null}));
vi.mock('./navigation-guard',()=>({useGuardedNavigation:()=>({route:vi.fn()})}));
import { Welcome } from './Landing';
afterEach(()=>{cleanup();fixture.agents=undefined;fixture.error='';});
it('uses roster counts on the home card',()=>{fixture.agents={needsYou:0,failed:0,working:3,ready:0,waiting:0,resolved:0};render(<Welcome/>);expect(screen.getByText('3 tasks working')).toBeTruthy();});
it('omits unavailable pulse',()=>{render(<Welcome/>);expect(screen.queryByText(/working/)).toBeNull();});
