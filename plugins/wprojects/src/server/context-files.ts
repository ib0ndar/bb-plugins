import { RpcRefusal } from './rpc-refusal';
import { posix } from 'node:path';
import type { ProjectRecord } from '../shell-contract';

interface SourcesRuntime {
  projects(): Promise<ProjectRecord[]>;
  listSourceFiles(hostId: string, root: string): Promise<{files:string[];truncated:boolean}>;
  readSourceFile(hostId: string, root: string, path: string): Promise<{text:string;size:number}>;
}
const safePath = (value:string) => !!value && !posix.isAbsolute(value) && !value.includes('\\') && !value.includes('\0') && value.split('/').every(part=>part!==''&&part!=='.'&&part!=='..');

/** Every file is revalidated against the enabled project's explicit source and host list. */
export class SourceFiles {
  constructor(private runtime:SourcesRuntime, private enabled:(id:string)=>boolean) {}
  async sources(id:string) {
    if (!this.enabled(id)) throw new RpcRefusal('forbidden', 'WProjects is off for this project');
    const project=(await this.runtime.projects()).find(p=>p.id===id);
    if (!project) throw new RpcRefusal('not_found', 'Project unavailable');
    return Promise.all(project.sources.map(async ({hostId,path},index)=>{
      let isGit=false; let branch:string|undefined;
      try {
        const head=await this.runtime.readSourceFile(hostId,path,posix.join(path,'.git/HEAD'));
        isGit=true;
        branch=/^ref: refs\/heads\/(.+)\s*$/.exec(head.text.trim())?.[1];
      } catch {
        try { const git=await this.runtime.readSourceFile(hostId,path,posix.join(path,'.git')); isGit=/^gitdir:\s*.+/m.test(git.text); } catch { /* absent or unreadable */ }
      }
      return {hostId,path,index,isGit,...(branch?{branch}:{})};
    }));
  }
  private async source(id:string,index:number) {
    if (!this.enabled(id)) throw new RpcRefusal('forbidden', 'WProjects is off for this project');
    const project=(await this.runtime.projects()).find(p=>p.id===id);
    const source=project?.sources[index];
    if (!source || !source.hostId || !posix.isAbsolute(source.path)) throw Error('Project source unavailable');
    return source;
  }
  async list(id:string,index:number) {
    const source=await this.source(id,index);
    const listing=await this.runtime.listSourceFiles(source.hostId,source.path);
    return {hostId:source.hostId,root:source.path,files:listing.files.filter(safePath),truncated:listing.truncated};
  }
  async read(id:string,index:number,relative:string) {
    if (!safePath(relative)) throw Error('Invalid source path');
    const source=await this.list(id,index);
    if (!source.files.includes(relative)) throw Error('File is not in this project source');
    const path=posix.join(source.root,relative);
    const result=await this.runtime.readSourceFile(source.hostId,source.root,path);
    if (result.size>1_000_000) throw Error('File is too large to preview');
    return {text:result.text,hostId:source.hostId,path};
  }
}
