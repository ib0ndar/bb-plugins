import { definePluginApp } from "@get-bb/plugin-sdk/app";
import { registerApp } from "./register";
import { installHostHeaderWorkaround } from "./host-header-workaround";
import { installProjectAccentStyles } from "./project-accent";

// Frozen after B0. Registrations live in ./register (owned by P1).
export default definePluginApp((app) => {
  installHostHeaderWorkaround();
  installProjectAccentStyles();
  registerApp(app);
});
