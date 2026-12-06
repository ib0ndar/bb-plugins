import {cleanup,fireEvent,waitFor} from "@testing-library/react";
import type {ComponentType} from "react";
import {afterEach,beforeEach,expect,it,vi} from "vitest";
import type {ExperimentalThreadActionTabProps,PluginSidebarSplitLayout} from "@get-bb/plugin-sdk/app";
import {loadPluginApp,mountPluginContentScripts,renderSlot,type CapturedPluginApp} from "@get-bb/plugin-sdk/testing/app";

const pluginId="chat-width";
const fixture='<div data-thread-window><div data-page-scroll-viewport><div class="mx-auto w-full"><div data-timeline-row-list="top-level"></div></div><div class="chat-prompt-box"><div data-app-composer-role="primary"></div></div></div></div>';
function addPane(id:string) {
 const pane=document.createElement("div");
 pane.dataset.splitPaneId=id;
 pane.innerHTML=fixture;
 document.body.append(pane);
 return pane;
}
const width=(pane:HTMLElement)=>pane.style.getPropertyValue("--chat-width-max");
const load=()=>loadPluginApp(()=>import("./app"));
const split:PluginSidebarSplitLayout={panes:["a","b"].map((paneId,index)=>({
 paneId,threadId:"thread-"+paneId,isFocused:index===0,rect:{x:index/2,y:0,width:0.5,height:1},
}))};
function renderControls(app:CapturedPluginApp,threadId="thread-a",sidebarSplitLayout?:PluginSidebarSplitLayout) {
 const tab=app.tabs[0];
 expect(tab).toMatchObject({id:"width",context:{kind:"thread"},availability:"action"});
 const component=tab.component as ComponentType<ExperimentalThreadActionTabProps>;
 return renderSlot({component},{threadId,environment:null,params:null},{pluginId,sidebarSplitLayout});
}

beforeEach(()=>{
 const values=new Map<string,string>();
 vi.stubGlobal("localStorage",{
  getItem:(key:string)=>values.get(key)??null,
  setItem:(key:string,value:string)=>values.set(key,value),
 });
});

afterEach(()=>{
 cleanup();
 document.body.replaceChildren();
 vi.unstubAllGlobals();
});

it("opens the registered Chat width thread tab from one header action",async()=>{
 const app=await load();
 expect(app.threadHeaderActions).toHaveLength(0);
 expect(app.threadActions).toHaveLength(1);
 expect(app.navPanels).toHaveLength(0);
 expect(app.tabs).toHaveLength(1);
 const tab={id:"width",context:{kind:"thread"},availability:"action"};
 expect(app.tabs[0]).toMatchObject({...tab,title:"Chat width"});
 const action=app.threadActions[0];
 expect(action).toMatchObject({id:"width",title:"Chat width",placement:"header"});
 const openTab=vi.fn(()=>true);
 // This registration only reads the panel controller and its own data.
 const input={panel:{openTab},data:{mode:"reading",reading:720,wide:1040}} as unknown as Parameters<typeof action.item>[0];
 const item=action.item(input)!;
 expect(item.label).toBe("Chat width");
 expect(item.detail).toBe("Reading · 720 px");
 await item.run({requestRename:vi.fn()});
 expect(openTab).toHaveBeenCalledExactlyOnceWith({tab});
});

it("applies Reading, Wide and Fill to every pane and restores bb default",async()=>{
 const app=await load();
 const a=addPane("a"),b=addPane("b");
 const scripts=await mountPluginContentScripts(app,{pluginId});
 try {
  const ui=renderControls(app,"thread-a",split);
  expect(width(a)).toBe("");
  for(const [preset,expected] of [["Reading","720px"],["Wide","1040px"],["Fill","none"]]) {
   fireEvent.click(ui.getByRole("radio",{name:new RegExp(preset)}));
   expect([width(a),width(b)]).toEqual([expected,expected]);
  }
  ui.unmount();
  expect(width(a)).toBe("none");
  const afterReopen=renderControls(app,"thread-a",split);
  fireEvent.click(afterReopen.getByRole("button",{name:"Use bb default"}));
  expect([width(a),width(b)]).toEqual(["",""]);
  expect(a.hasAttribute("data-chat-width-active")).toBe(false);
  expect(b.hasAttribute("data-chat-width-active")).toBe(false);
 } finally {
  // The host can dispose the generation before it unmounts the panel.
  await scripts.lifecycle.dispose();
 }
});

it("configures adaptive Fill margins in pixels or a percentage of each pane",async()=>{
 const app=await load();
 const a=addPane("a"),b=addPane("b");
 const scripts=await mountPluginContentScripts(app,{pluginId});
 try {
  const ui=renderControls(app,"thread-a",split);
  fireEvent.click(ui.getByRole("radio",{name:/Fill/}));
  const pixels=ui.getByRole("spinbutton",{name:"Margin on each side"});
  fireEvent.change(pixels,{target:{value:"80"}});
  expect([width(a),width(b)]).toEqual([
   "max(480px, calc(100% - 160px))","max(480px, calc(100% - 160px))",
  ]);
  fireEvent.keyDown(pixels,{key:"Enter"});
  fireEvent.click(ui.getByRole("radio",{name:"%"}));
  const percent=ui.getByRole("spinbutton",{name:"Margin on each side"});
  expect((percent as HTMLInputElement).value).toBe("0");
  fireEvent.change(percent,{target:{value:"6"}});
  expect([width(a),width(b)]).toEqual(["max(480px, 88%)","max(480px, 88%)"]);
  fireEvent.keyDown(percent,{key:"Enter"});
  fireEvent.click(ui.getByRole("radio",{name:"px"}));
  expect((ui.getByRole("spinbutton",{name:"Margin on each side"}) as HTMLInputElement).value).toBe("80");
 } finally {
  cleanup();
  await scripts.lifecycle.dispose();
 }
});

it("keeps saved widths active across late panes and replaced layouts, then cleans up",async()=>{
 window.localStorage.setItem(pluginId+":width-preferences:v1",JSON.stringify({
  version:1,mode:"wide",reading:720,wide:1180,
 }));
 const app=await load();
 const scripts=await mountPluginContentScripts(app,{pluginId});
 const pane=addPane("a");
 const oldViewport=pane.querySelector("[data-page-scroll-viewport]")!;
 try {
  await waitFor(()=>expect(width(pane)).toBe("1180px"));
  const replacement=oldViewport.cloneNode(true) as HTMLElement;
  replacement.querySelectorAll("[data-chat-width-column]").forEach(el=>el.removeAttribute("data-chat-width-column"));
  oldViewport.replaceWith(replacement);
  await waitFor(()=>expect(replacement.querySelectorAll("[data-chat-width-column]")).toHaveLength(2));
  expect(oldViewport.querySelectorAll("[data-chat-width-column]")).toHaveLength(0);
  const composer=replacement.querySelector(".chat-prompt-box")!;
  composer.remove();
  await waitFor(()=>expect(width(pane)).toBe(""));
  replacement.append(composer);
  await waitFor(()=>expect(width(pane)).toBe("1180px"));
 } finally {
  await scripts.lifecycle.dispose();
 }
 expect(width(pane)).toBe("");
 expect(pane.hasAttribute("data-chat-width-active")).toBe(false);
});

it("does not change another split pane from unsupported conversation controls",async()=>{
 const app=await load();
 const supported=addPane("a"),unsupported=addPane("b");
 unsupported.querySelector(".chat-prompt-box")!.remove();
 const scripts=await mountPluginContentScripts(app,{pluginId});
 try {
  const ui=renderControls(app,"thread-b",split);
  const reading=ui.getByRole("radio",{name:/Reading/});
  expect(reading.matches(":disabled")).toBe(true);
  expect(ui.getByText(/conversation layout is not supported/)).toBeTruthy();
  reading.click();
  expect(width(supported)).toBe("");
 } finally {
  cleanup();
  await scripts.lifecycle.dispose();
 }
});

it("keeps separate editable Reading and Wide widths",async()=>{
 const app=await load();
 const pane=addPane("a");
 const scripts=await mountPluginContentScripts(app,{pluginId});
 try {
  const ui=renderControls(app);
  fireEvent.click(ui.getByRole("radio",{name:/Reading/}));
  const input=ui.getByRole("spinbutton",{name:"Max width"});
  fireEvent.change(input,{target:{value:"840"}});
  expect(width(pane)).toBe("840px");
  fireEvent.keyDown(input,{key:"Enter"});
  fireEvent.click(ui.getByRole("radio",{name:/Wide/}));
  const slider=ui.getByRole("slider",{name:"Adjust Wide width"});
  fireEvent.input(slider,{target:{value:"1240"}});
  expect(width(pane)).toBe("1240px");
  fireEvent.keyUp(slider,{key:"ArrowRight"});
  fireEvent.click(ui.getByRole("radio",{name:/Reading/}));
  expect(width(pane)).toBe("840px");
  fireEvent.change(input,{target:{value:"2001"}});
  expect(input.getAttribute("aria-invalid")).toBe("true");
  fireEvent.blur(input);
  expect(width(pane)).toBe("840px");
  expect((input as HTMLInputElement).value).toBe("840");
  fireEvent.click(ui.getByRole("radio",{name:/Wide/}));
  expect(width(pane)).toBe("1240px");
 } finally {
  cleanup();
  await scripts.lifecycle.dispose();
 }
});
