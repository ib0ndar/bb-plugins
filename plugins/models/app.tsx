// The Models page: a settings section under Settings → Plugins → Models (S2 read-only mirror, S3 owner editor), and the
// native confirmation the `bb models` CLI raises in a thread. The server side stays in `server.ts`.
import { definePluginApp } from "@get-bb/plugin-sdk/app";
import { ConfirmChange } from "./ui/Editor";
import { ModelsPage } from "./ui/ModelsPage";

export default definePluginApp((app) => {
  app.slots.settingsSection({
    id: "models",
    title: "Models",
    description:
      "Providers, model cards and packs. Read-only while Models mirrors WProjects; the owner edits here after cutover.",
    component: ModelsPage,
  });
  app.slots.pendingInteraction({
    id: "confirm-change",
    component: ConfirmChange,
  });
});
