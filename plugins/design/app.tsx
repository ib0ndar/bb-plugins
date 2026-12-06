// Styles-only plugin: app.css carries the design tokens (tokens.css) and the global normalisation
// (global.css); BB compiles this entry into dist/app.js + app.css.
//
// The host retains a plugin's stylesheet only while one of its content-script generations is
// mounted, so a styles-only plugin needs a content script for its CSS to stay applied. This one
// changes no DOM.
import { definePluginApp } from "@get-bb/plugin-sdk/app";
import "./app.css";

export default definePluginApp((app) => {
  app.contentScripts.register({ id: "design", mount() {} });
});
