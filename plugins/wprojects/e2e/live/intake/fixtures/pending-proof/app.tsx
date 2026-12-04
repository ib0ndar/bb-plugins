import {createElement} from 'react';
import {definePluginApp,ThreadChat} from '@get-bb/plugin-sdk/app';
export default definePluginApp(app=>{
 app.slots.experimental_tab({context:{kind:'thread'},availability:'fixed',id:'pending-proof',title:'Pending proof',icon:'TestTube',layout:'flush',component:({threadId})=>createElement('div',{'data-pending-proof-embedded':'',style:{height:'100%'}},createElement(ThreadChat,{threadId,variant:'compact',layout:'contained',permissionPolicy:'inherit'}))});
});
