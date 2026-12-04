import {expect,it} from 'vitest';
import {missingDelivery} from '../../e2e/state-signals-contract';
it('rejects missing host delivery, missing publication and suppressed input counters',()=>{
 const steps=[{event:'thread:changed/title-changed',kind:'title',host:1,publishes:1}];
 expect(missingDelivery(steps,{title:1})).toEqual([]);
 expect(missingDelivery([{...steps[0]!,host:0}],{})).toHaveLength(1);
 expect(missingDelivery([{...steps[0]!,publishes:0}],{title:1})).toHaveLength(1);
 expect(missingDelivery(steps,{})).toHaveLength(1);
});
it('detects one suppressed same-kind input even when other turns produced counters',async()=>{
 const {missingKindInputs}=await import('../../e2e/state-signals-contract');
 expect(missingKindInputs(['thread.active','thread.active'],{active:1})).toEqual([{kind:'active',expected:2,actual:1}]);
 expect(missingKindInputs(['thread.active','thread.active'],{active:2})).toEqual([]);
 expect(missingKindInputs(['message.queued','thread:changed/queue-changed'],{queued:1})).toEqual([]);
 expect(missingKindInputs(['thread:changed/queue-changed'],{})).toEqual([]);
 expect(missingKindInputs(['thread:changed/title-changed'],{}, {event:'thread:changed/title-changed',kind:'title',host:1,publishes:0})).toEqual([]);
});
