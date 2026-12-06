export const MIN_WIDTH = 480;
export const MAX_WIDTH = 2000;
export const MIN_FILL_PIXELS = 0;
export const MAX_FILL_PIXELS = 400;
export const MIN_FILL_PERCENT = 0;
export const MAX_FILL_PERCENT = 25;
export type WidthMode = "native" | "reading" | "wide" | "fill";
export type Preset = "reading" | "wide";
export type FillUnit = "px" | "percent";
export type Preferences = {
  version: 2;
  mode: WidthMode;
  reading: number;
  wide: number;
  fillUnit: FillUnit;
  fillPixels: number;
  fillPercent: number;
};
export type WidthSnapshot = { preferences: Preferences; persistence: "ok" | "unavailable" };
type StorageLike = Pick<Storage,"getItem"|"setItem">;
const fillDefaults = {fillUnit:"px",fillPixels:0,fillPercent:0} as const;
const defaults: Preferences = { version: 2, mode: "native", reading: 720, wide: 1040, ...fillDefaults };
export const isWidth = (n: number) => Number.isInteger(n) && n >= MIN_WIDTH && n <= MAX_WIDTH;
export const isPreset = (mode: WidthMode): mode is Preset => mode === "reading" || mode === "wide";
export const isFillUnit = (unit: unknown): unit is FillUnit => unit === "px" || unit === "percent";
export const isFillMargin = (unit: FillUnit, n: number) => Number.isInteger(n) && (unit === "px"
  ? n >= MIN_FILL_PIXELS && n <= MAX_FILL_PIXELS
  : n >= MIN_FILL_PERCENT && n <= MAX_FILL_PERCENT);

const isMode = (mode: unknown): mode is WidthMode => typeof mode === "string" && ["native","reading","wide","fill"].includes(mode);

export function parsePreferences(raw: string | null): Preferences {
  try {
    const value: unknown = JSON.parse(raw ?? "null");
    if (value && typeof value === "object") {
      const p = value as Record<string,unknown>;
      if (isMode(p.mode) && typeof p.reading === "number" && isWidth(p.reading)
        && typeof p.wide === "number" && isWidth(p.wide)) {
        if (p.version === 1) return {version:2,mode:p.mode,reading:p.reading,wide:p.wide,...fillDefaults};
        if (p.version === 2 && isFillUnit(p.fillUnit)
          && typeof p.fillPixels === "number" && isFillMargin("px",p.fillPixels)
          && typeof p.fillPercent === "number" && isFillMargin("percent",p.fillPercent)) {
          return {version:2,mode:p.mode,reading:p.reading,wide:p.wide,
            fillUnit:p.fillUnit,fillPixels:p.fillPixels,fillPercent:p.fillPercent};
        }
      }
    }
  } catch { /* Unknown records stay untouched until the user commits a choice. */ }
  return {...defaults};
}

export function createWidthStore(pluginId: string, storage: () => StorageLike, events?: EventTarget) {
  const key = pluginId + ":width-preferences:v1";
  let snapshot: WidthSnapshot = {preferences:{...defaults},persistence:"ok"};
  try { snapshot = {...snapshot,preferences:parsePreferences(storage().getItem(key))}; }
  catch { snapshot = {...snapshot,persistence:"unavailable"}; }
  let committed = snapshot.preferences;
  const listeners = new Set<() => void>();
  const notify = () => listeners.forEach(listener => listener());
  const replace = (preferences: Preferences) => {snapshot = {...snapshot,preferences};notify();};
  const commit = () => {
    committed = snapshot.preferences;
    try {storage().setItem(key,JSON.stringify(committed));snapshot={...snapshot,persistence:"ok"};}
    catch {snapshot={...snapshot,persistence:"unavailable"};}
    notify();
  };
  const onStorage = (event: Event) => {
    const change=event as StorageEvent;
    if(change.key!==key && change.key!==null)return;
    committed=parsePreferences(change.newValue);
    snapshot={preferences:committed,persistence:"ok"};notify();
  };
  events?.addEventListener("storage",onStorage);
  return {
    key,
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {listeners.add(listener);return () => {listeners.delete(listener);};},
    select(mode: WidthMode) {replace({...snapshot.preferences,mode});commit();},
    preview(width: number) {
      if(!isWidth(width)) throw new RangeError("Width must be a whole number from 480 to 2000.");
      const mode=snapshot.preferences.mode;
      if(isPreset(mode))replace({...snapshot.preferences,[mode]:width});
    },
    selectFillUnit(fillUnit: FillUnit) {
      replace({...snapshot.preferences,fillUnit});commit();
    },
    previewFill(value: number) {
      const {fillUnit}=snapshot.preferences;
      if(!isFillMargin(fillUnit,value)) throw new RangeError("Fill margin is outside the supported range.");
      replace({...snapshot.preferences,[fillUnit==="px"?"fillPixels":"fillPercent"]:value});
    },
    commit,
    cancel() {replace({...committed});},
    dispose() {events?.removeEventListener("storage",onStorage);listeners.clear();},
  };
}
export type WidthStore = ReturnType<typeof createWidthStore>;
