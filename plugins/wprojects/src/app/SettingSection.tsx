import type { ReactNode } from 'react';

export function SettingSection({title,description,children}:{title:string;description?:string;children:ReactNode}) {
  return <section className="wp-setting-section" aria-label={title}><h2>{title}</h2>{description&&<p className="wp-muted">{description}</p>}{children}</section>;
}
export function SettingRow({label,hint,children}:{label:string;hint?:string;children:ReactNode}) {
  return <div className="wp-setting-row"><div><div className="wp-setting-label">{label}</div>{hint&&<p className="wp-muted">{hint}</p>}</div><div className="wp-setting-control">{children}</div></div>;
}
