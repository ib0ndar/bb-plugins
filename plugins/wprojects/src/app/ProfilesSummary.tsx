import { ModelsLink, useShellData } from '../bb-adapter-app';
import { Button, buttonVariants } from '../components/ui/button';
import { SettingRow, SettingSection } from './SettingSection';

export function ProfilesSummary({ projectId }: { projectId: string; onDirty?: (value: boolean) => void }) {
  const read = useShellData('profileRead', { projectId });
  if (read.error || read.data?.catalogError) return <p role="alert">Couldn't read the model catalog. {read.data?.catalogError ?? String(read.error ?? "")} <ModelsLink className={buttonVariants({variant:"outline"})}>Open in Models</ModelsLink> <Button variant="outline" onClick={() => void read.refresh()}>Retry</Button></p>;
  if (!read.data) return <p role="status">Loading profiles...</p>;
  const view = read.data;
  return <SettingSection title="Profiles">
    <SettingRow label={`${view.pack ? `Pack: ${view.pack} · ` : ""}Default: ${view.default} · ${view.readyCount ?? 0} ready, ${view.excludedCount ?? 0} excluded`}>
      <ModelsLink className={buttonVariants({variant:"outline"})}>Open in Models</ModelsLink>
    </SettingRow>
    {view.adoption && <div role="alert" className="wp-instructions-notice">{view.adoptionCode === 'import-stale' ? 'Spawns are paused: the Models import is out of date. Re-import in Models.'
      : view.adoptionCode === 'import-released' ? 'Spawns are paused: Models authority was released. Confirm a new import in Models.'
      : view.adoptionCode === 'import-missing' ? 'Spawns are paused: no Models import yet. Import in Models.'
      : 'Spawns are paused: Models has not adopted the catalog. Open Models to check the import.'}</div>}
  </SettingSection>;
}
