// The accepted grid (the design tokens, plugins/design/tokens.css; owner 2026-12-06), measured in real Chromium: a touch phone is desktop × 1.5 for
// every box, icon, dot and inset, and text follows +2 px. jsdom resolves neither var() in shorthands nor @media,
// so geometry is checked where it is laid out. The phone context emulates touch, so the real switch fires.
import {readFileSync} from 'node:fs';
import {chromium,type Browser,type Page} from 'playwright';
import {afterAll,beforeAll,describe,expect,it} from 'vitest';

const css=['../design/tokens.css','src/app/shell.css','src/app/turn-board.css'].map(path=>readFileSync(path,'utf8').replace(/^@import[^;]*;/m,'')).join('\n');

const SIDEBAR='<aside class="wp-sidebar wp-host-list" style="width:280px">'
  +'<div class="wp-hd wp-hd-1" id="hd1"><h2 class="wp-hd-main"><span class="wp-hd-label" id="section">Projects</span><span class="wp-hd-rule"></span></h2><button class="wp-slot" id="plus"><svg viewBox="0 0 16 16"></svg></button></div>'
  +'<div class="wp-row wp-project-link" id="project-row"><div class="wp-row-main" id="project"><span class="wp-project-status"><span class="wp-accent-chip" id="tile"><svg viewBox="0 0 16 16"></svg></span></span>'
  +'<span class="wp-sidebar-title" id="project-title"><span class="wp-sidebar-name">Everyday</span></span></div></div>'
  +'<div class="wp-hd wp-hd-2" id="hd2"><button class="wp-hd-main"><span class="wp-hd-label" id="group">Today</span></button></div>'
  +'<div class="wp-row wp-chat-link" id="chat-row"><button class="wp-root" id="chat"><span class="wp-sidebar-title" id="chat-title"><span class="wp-sidebar-name">A chat</span></span>'
  +'<span class="wp-signal-cell"><span class="wp-chat-mark" id="dot"></span></span></button>'
  +'<button class="wp-row-actions" id="menu" style="position:absolute;top:50%;transform:translateY(-50%)"><svg viewBox="0 0 16 16"></svg></button></div>'
  +'<div class="wp-row wp-chat-link" id="plain-row"><button class="wp-root" id="plain"><span class="wp-sidebar-title" id="plain-title"><span class="wp-sidebar-name">x</span></span><span class="wp-signal-cell"></span></button></div>'
  +'<div class="wp-archived-chats"><div class="wp-row wp-archived-chat" id="archived-row"><button class="wp-root"><span class="wp-chat-status"></span><span class="wp-chat-title" id="archived-title">Old chat</span></button></div></div>'
  +'<div class="wp-row wp-archive-row" id="archive-row"><span class="wp-ico"></span><span class="wp-chat-title" id="archive-title">Old project</span></div>'
  +'<span class="wp-chat-mark" data-mark="needsYou" id="ring"></span></aside>';

const BOARD=(width:number)=>`<div class="wp-turn-board" id="board" style="width:${width}px"><section><h3 class="wp-tb-group"><button class="wp-tb-head" id="head" aria-expanded="true"><span>Your turn</span><svg class="wp-tb-chev" id="chev" viewBox="0 0 16 16"></svg></button>`
  +'<button class="wp-tb-new" id="new"><svg viewBox="0 0 16 16"></svg></button></h3>'
  +'<article class="wp-tr" id="row" data-group="Your turn"><div class="wp-row-menu-zone"><div class="wp-tr-grid"><span class="wp-tr-glyph"><svg class="wp-status-mark" id="glyph" viewBox="0 0 16 16"></svg></span>'
  +'<button class="wp-tr-title" id="title"><span class="wp-tr-name">Task</span></button><span class="wp-tr-trail"><span class="wp-tr-age">5m</span></span></div>'
  +'<button class="wp-row-actions" id="more"><svg viewBox="0 0 16 16"></svg></button></div></article></section></div>';

let browser:Browser;
beforeAll(async()=>{browser=await chromium.launch({headless:true});});
afterAll(async()=>{await browser?.close();});

type Box={l:number;t:number;r:number;b:number;w:number;h:number};
async function open(mode:'desktop'|'phone'|'narrow',body:string):Promise<Page>{
  const context=await browser.newContext(mode==='phone'?{viewport:{width:390,height:844},hasTouch:true,isMobile:true}:{viewport:{width:mode==='narrow'?390:1440,height:900}});
  const page=await context.newPage();
  await page.setContent(`<!doctype html><meta name="viewport" content="width=device-width"><style>*{box-sizing:border-box}button{all:unset;box-sizing:border-box}body{margin:0;font-family:sans-serif}${css}</style>${body}`);
  return page;
}
const boxes=(page:Page,sel:Record<string,string>)=>page.evaluate(sel=>Object.fromEntries(Object.entries(sel).map(([k,s])=>{
  const r=document.querySelector(s)!.getBoundingClientRect();return [k,{l:r.left,t:r.top,r:r.right,b:r.bottom,w:r.width,h:r.height}];
})),sel) as Promise<Record<string,Box>>;
const style=(page:Page,s:string,props:string[],pseudo?:string)=>page.evaluate(([s,props,pseudo])=>{
  const cs=getComputedStyle(document.querySelector(s as string)!,pseudo as string|undefined);return (props as string[]).map(p=>cs.getPropertyValue(p));
},[s,props,pseudo] as const);

describe('grid tokens',()=>{
  for(const [mode,k] of [['desktop',1],['narrow',1],['phone',1.5]] as const){
    it(`${mode}: control 32, action 24, icons 20/16/12, dot 6 and steps 4/8/12/16, × ${k}; text 12/13/14 + ${k===1?0:2}`,async()=>{
      const page=await open(mode,'<i id="t"></i>');
      const read=await page.evaluate(()=>{const el=document.getElementById('t')!;el.style.display='block';
        return Object.fromEntries(['--ds-ctl','--ds-ctl-sm','--ds-ico-lg','--ds-ico','--ds-ico-sm','--ds-dot','--ds-sp-1','--ds-sp-2','--ds-sp-3','--ds-sp-4','--ds-fs-cap','--ds-fs-ui','--ds-fs-row'].map(name=>{
          el.style.width=`var(${name})`;return [name,el.getBoundingClientRect().width];}));});
      const add=k===1?0:2;
      expect(read).toEqual({'--ds-ctl':32*k,'--ds-ctl-sm':24*k,'--ds-ico-lg':20*k,'--ds-ico':16*k,'--ds-ico-sm':12*k,'--ds-dot':6*k,'--ds-sp-1':4*k,'--ds-sp-2':8*k,'--ds-sp-3':12*k,'--ds-sp-4':16*k,
        '--ds-fs-cap':12+add,'--ds-fs-ui':13+add,'--ds-fs-row':14+add});
      await page.context().close();
    });
  }
});

describe('sidebar on the grid',()=>{
  for(const [mode,k,cap,row] of [['desktop',1,12,14],['phone',1.5,14,16]] as const){
    it(`${mode}: rows and headers are ${32*k}; the logo is ${20*k} inset ${8*k} left; ⋯ and "+" are ${24*k} pills on the dot's axis; text ${cap}/${row}`,async()=>{
      const page=await open(mode,SIDEBAR);
      const b=await boxes(page,{row:'#project-row',tile:'#tile',title:'#project-title',hd1:'#hd1',hd2:'#hd2',plus:'#plus',plusIco:'#plus svg',chat:'#chat',menu:'#menu',menuIco:'#menu svg',dot:'#dot',ring:'#ring',plain:'#plain',plainTitle:'#plain-title'});
      expect([b.row!.h,b.hd1!.h,b.hd2!.h,b.chat!.h]).toEqual(Array(4).fill(32*k));
      // claude.ai anatomy (owner, 2026-12-06): a 20 px logo centred vertically, the title 8 px after it (36 from the row edge).
      expect([b.tile!.w,b.tile!.l-b.row!.l,b.tile!.t-b.row!.t,b.title!.l-b.tile!.r]).toEqual([20*k,8*k,6*k,8*k]);
      // The section "+" and the row ⋯ are 24 px pills whose centre is the right column's centre (16 px from the edge),
      // the same axis as the 6 px status dot; the ⋯ glyph is 20, the "+" glyph 16.
      expect([b.plus!.w,b.plus!.h,b.menu!.w,b.menu!.h]).toEqual(Array(4).fill(24*k));
      expect([b.plusIco!.w,b.menuIco!.w]).toEqual([16*k,20*k]);
      const cx=(x:Box)=>x.l+x.w/2;
      expect([b.row!.r-cx(b.plus!),b.row!.r-cx(b.menu!),b.chat!.r-cx(b.dot!)]).toEqual([16*k,16*k,16*k]);
      expect([b.dot!.w,b.dot!.h,b.ring!.w]).toEqual([6*k,6*k,6*k]);
      expect((await style(page,'#ring',['outline-style']))[0]).toBe('none');
      // Radius ladder (DESIGN.md §2): a row is md 8 / 12, the ⋯ and "+" pills sm 6 / 10.
      expect((await style(page,'#chat-row',['border-radius']))[0]).toBe(`${k===1?8:12}px`);
      expect((await style(page,'#menu',['border-radius']))[0]).toBe(`${k===1?6:10}px`);
      // Row tints are the design tokens, in any theme: text colour at 7.5 % on hover, 15 % when selected.
      await page.evaluate(()=>{document.documentElement.style.setProperty('--foreground','#fff');document.getElementById('chat-row')!.classList.add('wp-selected');});
      const paint=async(s:string)=>(await style(page,s,['background-image']))[0];
      expect(await paint('#chat-row')).toBe('linear-gradient(color(srgb 1 1 1 / 0.15), color(srgb 1 1 1 / 0.15))');
      if(mode==='desktop'){await page.hover('#plain');expect(await paint('#plain-row')).toBe('linear-gradient(color(srgb 1 1 1 / 0.075), color(srgb 1 1 1 / 0.075))');}
      // Optical centring: the title text is lifted by half the cap-to-x-height gap of its own font, so the x-height
      // (the ink mass of a mixed-case title) sits on the row centre rather than the cap height.
      // The lift moves the title's own clip box (overflow and fade mask live there), so the text is never cut, and
      // archived chats and archived projects are lifted the same way.
      const lifts=await page.evaluate(()=>([['#plain-row','#plain-title'],['#archived-row','#archived-title'],['#archive-row','#archive-title']] as const).map(([r,t])=>{
        const row=document.querySelector(r)!.getBoundingClientRect(),el=document.querySelector(t)!,title=el.getBoundingClientRect();
        const probe=(u:string)=>{const i=document.createElement('i');i.style.cssText=`position:absolute;height:1${u}`;el.append(i);const h=i.getBoundingClientRect().height;i.remove();return h;};
        const text=(el.querySelector('.wp-sidebar-name')??el).getBoundingClientRect();
        return {want:(probe('ex')-probe('cap'))/2,got:title.top-row.top-(row.height-title.height)/2,textInBox:text.top>=title.top-0.01&&text.bottom<=title.bottom+0.01};}));
      for(const lift of lifts){expect(lift.want).toBeLessThan(-0.5);expect(lift.got).toBeCloseTo(lift.want,1);expect(lift.textInBox).toBe(true);}
      // A chat with no mark: the title runs to the same inset on the right as on the left.
      expect(b.plain!.r-b.plainTitle!.r).toBeCloseTo(b.plainTitle!.l-b.plain!.l,1);
      expect(b.plainTitle!.l-b.plain!.l).toBe(8*k);
      // Header labels start on the same line as the row titles.
      const labels=await boxes(page,{section:'#section',group:'#group'});
      expect([labels.section!.l-b.hd1!.l,labels.group!.l-b.hd2!.l]).toEqual([8*k,8*k]);
      expect((await style(page,'#section',['font-size']))[0]).toBe(`${cap}px`);
      expect((await style(page,'#group',['font-size']))[0]).toBe(`${cap}px`);
      expect((await style(page,'#project-title',['font-size']))[0]).toBe(`${row}px`);
      await page.context().close();
    });
  }
});

describe('Task Board on the grid',()=>{
  for(const [mode,k,cap,row,width] of [['desktop',1,12,14,600],['phone',1.5,14,16,390]] as const){
    it(`${mode}: a one-line row is ${32*k} with its glyph ${16*k} inset ${8*k}; header, "+" and ⋯ follow`,async()=>{
      const page=await open(mode,BOARD(width));
      const b=await boxes(page,{board:'#board',row:'#row',glyph:'#glyph',title:'#title',more:'#more',moreIco:'#more svg',head:'#head',chev:'#chev',plus:'#new',plusIco:'#new svg'});
      expect(b.row!.h).toBe(32*k);
      expect([b.glyph!.w,b.glyph!.l-b.row!.l,b.glyph!.t-b.row!.t,b.title!.l-b.glyph!.r]).toEqual([16*k,8*k,8*k,8*k]);
      expect([b.more!.w,b.more!.h,b.moreIco!.w,b.row!.r-b.moreIco!.r,b.moreIco!.t-b.row!.t]).toEqual([32*k,32*k,16*k,8*k,8*k]);
      expect([b.head!.h,b.chev!.w,b.plus!.w,b.plus!.h,b.plusIco!.w]).toEqual([32*k,12*k,32*k,32*k,16*k]);
      // The header "+" glyph sits on the rows' right axis, under which the ⋯ and the age sit.
      expect(b.plusIco!.r).toBe(b.moreIco!.r);
      expect(b.row!.l-b.board!.l).toBe(16*k-8*k);
      expect(await style(page,'#title',['font-size','font-weight'])).toEqual([`${row}px`,'500']);
      expect(await style(page,'#head',['font-size','text-transform','letter-spacing'])).toEqual([`${cap}px`,'none','normal']);
      // Sentence case keeps the rule line (owner, 2026-12-06).
      expect(await style(page,'#head',['content','height'],'::after')).toEqual(['""','1px']);
      await page.evaluate(()=>document.getElementById('row')!.setAttribute('data-unread',''));
      expect((await style(page,'#title',['font-weight']))[0]).toBe('600');
      await page.context().close();
    });
  }
});

describe('narrow Task Board',()=>{
  for(const [mode,k] of [['desktop',1],['phone',1.5]] as const){
    it(`${mode}: under 440px the trail only holds the ⋯ place, so a Finished title runs to ${32*k+8*k}px from the row edge`,async()=>{
      const page=await open(mode,BOARD(360).replace('data-group="Your turn"','data-group="Finished"')
        .replace('<button class="wp-row-actions"','<button class="wp-row-resolve" id="resolve"><svg viewBox="0 0 16 16"></svg></button><button class="wp-row-actions"'));
      const b=await boxes(page,{row:'#row',title:'#title',moreIco:'#more svg'});
      expect(b.row!.r-b.title!.r).toBe(32*k+8*k);
      expect(b.row!.r-b.moreIco!.r).toBe(8*k);
      // Quick Resolve has no place here (it stays in the ⋯ menu): hidden on hover and on focus, not drawn over the title.
      await page.hover('#title');
      expect((await style(page,'#resolve',['display']))[0]).toBe('none');
      await page.mouse.move(0,0);await page.focus('#title');
      expect((await style(page,'#resolve',['display']))[0]).toBe('none');
      await page.context().close();
    });
  }
});

describe('overlays on the ladder',()=>{
  for(const [mode,k] of [['desktop',1],['phone',1.5]] as const){
    it(`${mode}: the title hint is a tooltip (md, caption text); the project menu is lg 10 on a desktop and an xl sheet on a phone`,async()=>{
      const page=await open(mode,'<span class="wp-sidebar-title-hint" id="hint">Long title</span><aside class="wp-sidebar"><div class="wp-project-menu"><div class="wp-menu-content" id="sheet"><button>Rename</button></div></div></aside>');
      expect(await style(page,'#hint',['border-radius','font-size'])).toEqual([`${k===1?8:12}px`,`${k===1?12:14}px`]);
      expect((await style(page,'#sheet',['border-top-left-radius']))[0]).toBe(k===1?'10px':'18px');
      await page.context().close();
    });
  }
});

describe('without the design plugin',()=>{
  it('falls back to the desktop grid from the plugin\'s own var() fallbacks',async()=>{
    const own=['src/app/shell.css','src/app/turn-board.css'].map(path=>readFileSync(path,'utf8').replace(/^@import[^;]*;/m,'')).join('\n');
    for(const touch of [false,true]){
      const context=await browser.newContext(touch?{viewport:{width:390,height:844},hasTouch:true,isMobile:true}:{viewport:{width:1440,height:900}});
      const page=await context.newPage();
      await page.setContent(`<!doctype html><meta name="viewport" content="width=device-width"><style>*{box-sizing:border-box}button{all:unset;box-sizing:border-box}body{margin:0;font-family:sans-serif}${own}</style>${SIDEBAR}`);
      const got=await page.evaluate(()=>{const row=document.getElementById('chat-row')!,menu=document.getElementById('menu')!;
        return {row:row.getBoundingClientRect().height,radius:getComputedStyle(row).borderTopLeftRadius,menu:menu.getBoundingClientRect().width};});
      expect(got).toEqual({row:32,radius:'8px',menu:24});
      await context.close();
    }
  });
});

describe('project row with a needs-you mark',()=>{
  const ROW='<aside class="wp-sidebar wp-host-list" style="width:280px"><div class="wp-row wp-project-link" id="row">'
    +'<button class="wp-row-main" id="main"><span class="wp-project-status"><svg viewBox="0 0 16 16"></svg></span><span class="wp-sidebar-title" id="title"><span class="wp-sidebar-name">A long project name that runs under the marks</span></span></button>'
    +'<button class="wp-project-action wp-signal-cell" id="board" aria-label="Open Task Board for P"><span class="wp-chat-mark" data-mark="needsYou"></span></button>'
    +'<div class="wp-menu wp-project-menu"><button id="menu" aria-label="Actions for P"><svg viewBox="0 0 16 16"></svg></button></div></div></aside>';
  const probe=(page:Page)=>page.evaluate(()=>{
    const rect=(id:string)=>document.getElementById(id)!.getBoundingClientRect();
    const hits=(id:string)=>{const r=rect(id),el=document.elementFromPoint(r.left+r.width/2,r.top+r.height/2);return !!el?.closest(`#${id}`);};
    const board=rect('board'),menu=rect('menu'),title=rect('title');
    return {apart:board.right<=menu.left,boardHit:hits('board'),menuHit:hits('menu'),titleClear:title.right<=board.left+1,
      boardShown:getComputedStyle(document.getElementById('board')!).visibility,menuShown:getComputedStyle(document.querySelector('.wp-project-menu')!).opacity};
  });
  it('keeps the mark and the "⋯" both clickable on hover and with the menu open (desktop)',async()=>{
    const page=await open('desktop',ROW);
    await page.hover('#main');
    expect(await probe(page)).toEqual({apart:true,boardHit:true,menuHit:true,titleClear:true,boardShown:'visible',menuShown:'1'});
    await page.click('#board');await page.hover('#menu');
    await page.$eval('#menu',el=>el.setAttribute('aria-expanded','true'));
    await page.mouse.move(900,800);
    expect(await probe(page)).toEqual({apart:true,boardHit:true,menuHit:true,titleClear:true,boardShown:'visible',menuShown:'1'});
    await page.context().close();
  });
  it('leaves the mark alone in the right column when no "⋯" shows',async()=>{
    const page=await open('desktop',ROW);
    await page.mouse.move(900,800);
    const got=await page.evaluate(()=>{const row=document.getElementById('row')!.getBoundingClientRect(),b=document.getElementById('board')!.getBoundingClientRect();return {right:row.right-b.right,width:b.width};});
    expect(got).toEqual({right:0,width:32});
    await page.context().close();
  });
});

describe('narrow window layout follows bb\'s drawer, not the phone query',()=>{
  const sheets=['src/app/shell.css','src/app/memory.css','src/app/context.css'].map(path=>readFileSync(path,'utf8').replace(/^@import[^;]*;/m,'')).join('\n');
  const PAGE='<header class="wp-header"><details class="wp-menu wp-header-project" id="switcher"><summary>Project</summary></details></header>'
    +'<div class="wp-memory-panes" id="panes"><div class="wp-memory-list">list</div><div class="wp-memory-content" id="note">note</div></div>'
    +'<div class="wp-context-layout" id="ctx"><div class="wp-context-tabs"></div><div role="tabpanel"></div></div>';
  const DRAWER='<div data-sidebar="panel" data-vaul-drawer-direction="left" inert></div>';
  const look=async(viewport:{width:number;height:number},touch:boolean,drawer:boolean)=>{
    const context=await browser.newContext({viewport,...(touch?{hasTouch:true,isMobile:true}:{})});
    const page=await context.newPage();
    await page.setContent(`<!doctype html><meta name="viewport" content="width=device-width"><style>${sheets}</style>${drawer?DRAWER:''}${PAGE}`);
    const got=await page.evaluate(()=>{const s=(id:string)=>getComputedStyle(document.getElementById(id)!);
      return {switcher:s('switcher').display!=='none',panes:s('panes').display,note:s('note').display,ctx:s('ctx').flexDirection};});
    await context.close();return got;
  };
  it('a narrow desktop window with the drawer shows the switcher and stacks the panes',async()=>{
    expect(await look({width:600,height:800},false,true)).toEqual({switcher:true,panes:'block',note:'none',ctx:'column'});
  });
  it('a touch phone (bb shows the drawer there too) gets the same layout',async()=>{
    expect(await look({width:390,height:844},true,true)).toEqual({switcher:true,panes:'block',note:'none',ctx:'column'});
  });
  it('a wide desktop window with the docked sidebar keeps the two panes and hides the switcher',async()=>{
    const wide=await look({width:1440,height:900},false,false);
    expect(wide.switcher).toBe(false);expect(wide.panes).not.toBe('block');expect(wide.note).not.toBe('none');
  });
});
