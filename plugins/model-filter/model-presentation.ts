import type { Catalog, CatalogModel } from "./preferences";

function shortName(id: string): string {
  return id
    .replace(/^gpt-(?=\d)/, "")
    .replace(
      /\b(sol|terra|astra|luna)\b/g,
      (s) => s[0].toUpperCase() + s.slice(1),
    )
    .replace(
      /^claude-(opus|sonnet)-(\d+)-(\d+)(.*)$/,
      (_, family, major, minor, tail) =>
        `Claude ${family[0].toUpperCase() + family.slice(1)} ${major}.${minor}${tail.replace(/-thinking$/, " Thinking")}`,
    )
    .replace(/^mimo-v(\d+\.\d+)-pro$/, "MiMo V$1 Pro")
    .replace(/^deepseek-v(\d+\.\d+)-flash$/, "DeepSeek V$1 Flash")
    .replace(/^gemini-/, "Gemini ")
    .replace(/-flash/g, " Flash")
    .replace(/-lite/g, " Lite")
    .replace(/-high/g, " High")
    .replace(/-image/g, " Image")
    .replace(/^gpt-oss-/, "GPT-OSS ");
}

/**
 * Presentation only: never rewrite model IDs or cached catalog objects.
 * ACP router agents (provider ids `acp-*`) expose routed ids such as
 * `custom:opencode-go:<model>` or `google-pool/<model>`; those get a short
 * label and their route as the muted qualifier. Other ids stay native.
 */
export function presentCatalog<T extends Catalog>(
  data: T,
  providerId?: string,
): T {
  if (!providerId?.startsWith("acp-")) return data;
  const present = (row: CatalogModel): CatalogModel => {
    if (row.model.startsWith("google-pool/")) {
      return {
        ...row,
        displayName: shortName(row.model.slice(12)),
        routeProviderId: "antigravity-pool",
      };
    }
    const routes = [
      ["custom:opencode-go:", "opencode-go"],
      ["opencode-go:", "opencode-go"],
      ["custom:antigravity-pool:", "antigravity-pool"],
      ["openai-codex:", "codex"],
      ["custom:ollama:", "local"],
      ["ollama:", "local"],
      ["llamacpp:", "local"],
    ];
    const route = routes.find(([prefix]) => row.model.startsWith(prefix));
    if (!route) return row;
    return {
      ...row,
      displayName: shortName(row.model.slice(route[0].length)),
      routeProviderId: route[1],
    };
  };
  return {
    ...data,
    models: data.models.map(present),
    ...(data.selectedOnlyModels
      ? { selectedOnlyModels: data.selectedOnlyModels.map(present) }
      : {}),
  };
}
