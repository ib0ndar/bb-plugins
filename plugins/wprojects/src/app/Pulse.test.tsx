// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { Pulse } from './Pulse';
import { pulseLabel, type AgentCounts } from './pulse-model';
const counts=(over:Partial<AgentCounts>={}):AgentCounts=>({needsYou:0,failed:0,working:0,ready:0,waiting:0,resolved:0,...over});
afterEach(cleanup);
it('omits zero and non-pulse states',()=>{const {container}=render(<Pulse agents={counts({ready:9,waiting:2,resolved:4})}/>);expect(container.textContent).toBe('');expect(pulseLabel(counts())).toBe('Tasks');});
it('orders mixed states and names the same items',()=>{const agents=counts({needsYou:1,working:5,failed:1});render(<Pulse agents={agents}/>);expect(screen.getByText('1 needs you')).toBeTruthy();expect(screen.getByText('1 failed')).toBeTruthy();expect(screen.getByText('5 tasks working')).toBeTruthy();expect(pulseLabel(agents)).toBe('Tasks, 1 needs you, 1 failed, 5 tasks working');expect(screen.getByRole('img',{name:'1 needs you, 1 failed, 5 tasks working'})).toBeTruthy();});
it('explains occupied slots separately and mutes the reached cap',()=>{const {container}=render(<Pulse agents={counts({working:7})} running={{used:3,cap:3}}/>);expect(screen.getByText('Project limit: 3').closest('[data-muted]')).toBeTruthy();expect(container.querySelector('[data-state=waiting]')).toBeNull();});
it('omits slots without a cap',()=>{render(<Pulse agents={counts({working:2})} running={{used:2}}/>);expect(screen.queryByText(/of/)).toBeNull();});

it('keeps a configured cap visible at zero occupancy',()=>{render(<Pulse agents={counts()} running={{used:0,cap:10}} compact/>);expect(screen.getByText('Project limit: 10')).toBeTruthy();expect(screen.getByText('≤10')).toBeTruthy();expect(pulseLabel(counts(),{used:0,cap:10})).toBe('Tasks, Project limit: 10');});

it('slots below capacity have no waiting glyph either',()=>{const {container}=render(<Pulse running={{used:1,cap:3}}/>);expect(screen.getByText('Project limit: 3')).toBeTruthy();expect(container.querySelector('.wp-status-mark')).toBeNull();});

it('shows the running number once when execution and project capacity agree',()=>{
 render(<Pulse agents={counts({working:2})} running={{used:2,cap:10}}/>);
 expect(screen.getByText('2 tasks working')).toBeTruthy();
 expect(screen.queryByText('2 of 10 project slots')).toBeNull();
 expect(screen.getByText('Project limit: 10')).toBeTruthy();
});

it('keeps execution separate from admission occupancy, even when numbers differ',()=>{
 render(<Pulse agents={counts({working:1})} running={{used:3,cap:10}}/>);
 expect(screen.getByText('1 tasks working')).toBeTruthy();
 expect(screen.getByText('Project limit: 10')).toBeTruthy();
 expect(screen.queryByText('3 of 10 running')).toBeNull();
});

it('counts-only header keeps idle and hides zero, resolved and capacity values',()=>{
 const {container}=render(<Pulse agents={counts({ready:7,working:2,needsYou:0,failed:1,resolved:100,waiting:4})} running={{used:5,cap:15}} countsOnly/>);
 expect(container.textContent).toBe('721');
 expect(Array.from(container.querySelectorAll('[data-pulse-state]')).map(el=>el.getAttribute('title'))).toEqual(['7 idle','2 tasks working','1 failed']);
 expect(pulseLabel(counts({ready:7}),undefined,true)).toBe('Tasks, 7 idle');
});
