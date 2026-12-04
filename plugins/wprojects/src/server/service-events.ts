import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { resolve, join, relative, isAbsolute, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { HANDOFF_MAX_BYTES, parseRestartEnvelope, type RestartEnvelope } from '../types';

/** Resolve and open the same bounded regular file without following a final symlink. */
export async function restartEnvelope(brain:string, path:string, fields:Pick<RestartEnvelope,'note'|'language'|'usedTokens'>={}):Promise<RestartEnvelope> {
  const sourceBrain=resolve(brain);brain=await realpath(sourceBrain);
  const root=join(brain,'handoff');
  if((await lstat(root)).isSymbolicLink()||await realpath(root)!==root)throw new Error('Handoff directory must not be a symlink');
  const requested=resolve(sourceBrain,path),fromSource=relative(sourceBrain,requested);
  const outsideSource=fromSource==='..'||fromSource.startsWith('..'+sep)||isAbsolute(fromSource);
  const file=outsideSource ? requested : resolve(brain,fromSource),inside=relative(root,file);
  if(!inside||inside.startsWith('..')||isAbsolute(inside)||await realpath(file)!==file)throw new Error('Handoff must be inside the brain handoff directory without symlinks');
  if(!(await lstat(file)).isFile())throw new Error("Handoff must be a regular file");
  const handle=await open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try {
    const stat=await handle.stat();if(!stat.isFile()||stat.size<1||stat.size>HANDOFF_MAX_BYTES)throw new Error('Handoff must be a nonempty bounded regular file');
    const bytes=await handle.readFile();if(bytes.length!==stat.size)throw new Error('Handoff changed during validation');
    return parseRestartEnvelope({schema:'wprojects.restart/1',handoff:{path:file,bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')},...fields});
  } finally { await handle.close(); }
}
