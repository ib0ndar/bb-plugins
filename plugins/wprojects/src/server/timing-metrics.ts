/** Content-free lifetime aggregates. Integer-ms frequency tables avoid retaining
 * one object per operation; quantiles use the nearest-rank convention. */
interface Series {count:number;max:number;bins:Map<number,number>}
const empty=():Series=>({count:0,max:0,bins:new Map()});
export class TimingMetrics {
 private rows=new Map<string,{wait:Series;hold:Series}>();
 record(key:string,phase:'wait'|'hold',elapsed:number){
  const ms=Math.max(0,Math.round(elapsed)),row=this.rows.get(key)??{wait:empty(),hold:empty()};this.rows.set(key,row);
  const series=row[phase];series.count++;series.max=Math.max(series.max,ms);series.bins.set(ms,(series.bins.get(ms)??0)+1);
 }
 snapshot(){
  const summarize=(series:Series)=>{
   const sorted=[...series.bins].sort(([a],[b])=>a-b);
   const quantile=(q:number)=>{let count=0;for(const [ms,n] of sorted){count+=n;if(count>=Math.ceil(series.count*q))return ms;}return 0;};
   return {count:series.count,p50:quantile(.5),p95:quantile(.95),max:series.max};
  };
  return Object.fromEntries([...this.rows].map(([key,row])=>[key,{wait:summarize(row.wait),hold:summarize(row.hold)}]));
 }
}
