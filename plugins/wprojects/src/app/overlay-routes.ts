import {t} from './strings';
/** Routes that open in the plugin-drawn dialog (ShellDialog); every other route is a panel page. */
export function overlayTitle(path:string):string|null {
  if(path==='new')return 'New project';
  if(path==='profiles')return 'Profile catalog';
  if(/^p\/proj_[a-zA-Z0-9]+\/context(?:\/(instructions|memory|profiles|roles|files|library))?$/.test(path))return 'Project settings';
  if(/^direction\/thr_[a-zA-Z0-9]+\/(?:proj_[a-zA-Z0-9]+)?$/.test(path))return t('new.title');
  if(/^(start|replace)\/proj_[a-zA-Z0-9]+$/.test(path))return path.startsWith('replace')?'Replace Project chat':'Start Project chat';
  return null;
}
