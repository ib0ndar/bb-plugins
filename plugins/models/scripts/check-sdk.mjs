import { fileURLToPath } from "node:url";
import { experimental_scanPublicSdkOnly } from "@get-bb/plugin-sdk/testing";

const root = fileURLToPath(new URL("../", import.meta.url));
const result = experimental_scanPublicSdkOnly(root, {
  // Tests only: the SDK testing host, vitest, better-sqlite3 (an in-memory revision database) and Testing Library. The
  // page (`app.tsx`, `ui/`) imports the public app SDK, react and zod types; `src/` and `server.ts` the public SDK and zod.
  allow: [
    /^@get-bb\/plugin-sdk\/testing$/,
    /^vitest$/,
    /^better-sqlite3$/,
    /^zod$/,
    /^@testing-library\/react$/,
    /^react(?:-dom)?(?:\/.*)?$/,
  ],
});
if (result.violations.length || result.privateDependencies.length) {
  console.error(
    JSON.stringify(
      {
        violations: result.violations.slice(0, 20),
        privateDependencies: result.privateDependencies,
        totalViolations: result.violations.length,
      },
      null,
      2,
    ),
  );
  process.exitCode = 1;
} else {
  console.log(`Public SDK scan passed (${result.files.length} source files).`);
}
