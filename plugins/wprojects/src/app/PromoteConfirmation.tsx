import { Button } from "../components/ui/button";
import type { PluginPendingInteractionProps } from '@get-bb/plugin-sdk/app';
import { useState } from 'react';
import { profileDiff } from '../profiles-diff';

export function PromoteConfirmation({ interaction, submit, cancel }: PluginPendingInteractionProps) {
  const [busy, setBusy] = useState(false);
  const payload = interaction.payload as { id?: string; global?: unknown; fork?: unknown };
  return <section aria-label="Confirm profile promotion">
    <p>Promote profile {payload.id} to the global catalog?</p>
    <p>Changes from global to project fork</p><pre>{profileDiff(payload.global, payload.fork).join("\n") || "No fields changed."}</pre>
    <div className="mt-3 flex justify-end gap-2">
    <Button variant="default" size="default" disabled={busy} onClick={() => { setBusy(true); void submit({ confirmed: true, interactionId: interaction.id }); }}>Promote</Button>
    <Button variant="outline" size="default" disabled={busy} onClick={() => { setBusy(true); void cancel(); }}>Cancel</Button>
    </div>
  </section>;
}
