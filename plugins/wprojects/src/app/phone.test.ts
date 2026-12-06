// One phone switch and one grid (plugins/design/DESIGN.md §1, §8): the plugin's CSS and scripts use the design tokens'
// phone query and its var(--ds-*) values, never a breakpoint or a grid copy of their own.
import {readdirSync,readFileSync} from 'node:fs';
import {describe,expect,it} from 'vitest';
import {DRAWER_SELECTOR,PHONE_QUERY} from './phone';

const tokens=readFileSync('../design/tokens.css','utf8');
const sheets=readdirSync('src/app').filter(name=>name.endsWith('.css')).map(name=>({name,css:readFileSync(`src/app/${name}`,'utf8').replace(/\/\*[\s\S]*?\*\//g,'')}));

describe('design system',()=>{
  it('the script query is the tokens\' phone query',()=>{
    expect(tokens).toContain(`@media ${PHONE_QUERY} {`);
  });
  it('every viewport-width media query is the phone query',()=>{
    const queries=sheets.flatMap(({name,css})=>[...css.matchAll(/@media([^{]*)\{/g)].map(m=>({name,query:m[1]!.trim()})));
    const width=queries.filter(({query})=>/width/.test(query));
    expect(width.length).toBeGreaterThan(0);
    expect(width.filter(({query})=>query!==PHONE_QUERY&&query!==`not all and ${PHONE_QUERY}`)).toEqual([]);
    for(const {name,css} of sheets)expect({name,scripts:/matchMedia\?*\.?\(\s*['"]\(max-width/.test(css)}).toEqual({name,scripts:false});
  });
  it('narrow-window layout follows bb\'s drawer, through the one selector',()=>{
    const copies=sheets.flatMap(({name,css})=>[...css.matchAll(/:has\((\[data-sidebar[^)]*)\)/g)].map(m=>({name,selector:m[1]})));
    expect(copies.length).toBeGreaterThan(10);
    expect(copies.filter(({selector})=>selector!==DRAWER_SELECTOR)).toEqual([]);
  });
  it('no private copy of the grid or of the state tints',()=>{
    const grid=/--wp-(k|ctl|act|ico|ico-sm|ico-lg|dot|sp-\d|fs-\w+|lh-\w+|row-height|icon-column|row-gap|rail|xs|xs-lh|action-size|hover-tint|selection-tint|focus-tint)\b/;
    expect(sheets.filter(({css})=>grid.test(css)).map(({name})=>name)).toEqual([]);
    expect(sheets.filter(({css})=>/var\(--(state-hover|state-active|surface-selected)\b/.test(css)).map(({name})=>name)).toEqual([]);
  });
  it('reads the tokens at run time: no import, every var(--ds-*) falls back to the desktop value',()=>{
    // A git install of a public plugin checks out only its own directory, so ../design cannot be bundled; the installed
    // design plugin supplies the values, and without it the plugin renders the desktop grid.
    expect(sheets.filter(({css})=>/@import[^;]*design/.test(css)).map(({name})=>name)).toEqual([]);
    const root=tokens.slice(tokens.indexOf(':root {'),tokens.indexOf('@media')).replace(/\/\*[\s\S]*?\*\//g,'');
    const defs=new Map([...root.matchAll(/(--ds-[a-z0-9-]+):\s*([^;]+);/g)].map(m=>[m[1]!,m[2]!.trim()]));
    const desktop=(name:string):string=>{
      const value=defs.get(name)!.replace(/var\((--ds-[a-z0-9-]+)\)/g,(_,n:string)=>desktop(n));
      const sum=/^calc\(([\d.\spx*/+\-()]+)\)$/.exec(value)?.[1];
      return sum?`${Number(Function(`return ${sum.replaceAll('px','')}`)())}px`:value;
    };
    const uses=sheets.flatMap(({name,css})=>[...css.matchAll(/var\((--ds-[a-z0-9-]+)(?:,\s*((?:[^()]|\([^()]*(?:\([^()]*\))*[^()]*\))*))?\)/g)].map(m=>({name,token:m[1]!,fallback:m[2]?.trim()})));
    expect(uses.length).toBeGreaterThan(300);
    expect(uses.filter(({token,fallback})=>!defs.has(token)||fallback!==desktop(token))).toEqual([]);
  });
});
