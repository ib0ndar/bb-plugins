// Board notices. A notice that blocks starting tasks sits on top; an informational one is a quiet
// footnote under the list. Each is a title, one plain sentence and at most one button that opens the
// place to fix it: never a command, an id, a file path or a raw error body.
import type { ReactNode } from "react";
import type { ProjectState } from "../types";
import type { CoordinatorControls } from "./Controls";
import { PauseButton } from "./Controls";
import { useGuardedNavigation } from "./navigation-guard";
import { t } from "./strings";

function Notice({ id, title, children, action, role = "status" }: { id: string; title: string; children?: ReactNode; action?: ReactNode; role?: "status" | "alert" }) {
  return (
    <section className="wp-notice" data-block="" role={role} data-testid={id}>
      <span><b>{title}</b>{children}</span>
      {action}
    </section>
  );
}

/** A button that opens the project's task profiles; it reads navigation only when it is shown. */
function OpenTab({ projectId, label, quiet }: { projectId: string; label: string; quiet?: boolean }) {
  const nav = useGuardedNavigation();
  return <button type="button" className={quiet ? "wp-tr-btn wp-tr-quiet" : "wp-tr-btn"} onClick={() => nav.route(`p/${projectId}/context/profiles`)}>{label}</button>;
}

/** The server counts running tasks, all or per provider; any other counter is named as it is. */
const capLine = ({ counter, used, cap }: { counter: string; used: number; cap: number }) => counter.startsWith("running ")
  ? t("banner.caps.detail", { used, cap, counter: counter === "running children" ? "tasks" : counter.slice(8) + " tasks" })
  : t("banner.caps.used", { used, cap, counter });

/** Notices that stop new tasks from starting. */
export function Banners(props: {
  state: ProjectState | null;
  configurationError?: string;
  controls: CoordinatorControls;
}) {
  const { state, controls } = props;
  if (state?.enabled === false) return null;
  const projectId = state?.projectId;
  const catalogBroken = Boolean(state?.configurationErrors?.length);
  const configBroken = Boolean(props.configurationError) || catalogBroken;
  const spawn = state?.rateWindows?.spawn;
  return (
    <>
      {state?.implicitProfile && <Notice id="banner-implicit" title={t("banner.implicit.title")}
        action={<OpenTab projectId={state.projectId} label={t("threads.setupProfiles")} />}>{t("banner.implicit.body")}</Notice>}
      {controls.paused && <Notice id="banner-paused" title={t("banner.paused.title")} action={<PauseButton controls={controls} />}>{t("banner.paused.body")}</Notice>}
      {Boolean(state?.reachedCaps?.length) && <Notice id="banner-caps" title={t("banner.caps.title")}>
        {state!.reachedCaps!.map(cap => <span className="wp-notice-line" key={cap.counter}>{capLine(cap)}</span>)}
      </Notice>}
      {spawn && spawn.used >= spawn.cap && <Notice id="banner-rate" title={t("banner.rate.spawn", { used: spawn.used, cap: spawn.cap })}>
        {spawn.nextAt === null ? t("banner.rate.unavailable") : t("banner.rate.next", { time: new Date(spawn.nextAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) })}
      </Notice>}
      {configBroken && <Notice id="banner-config" role="alert" title={t("banner.config.title")}
        action={catalogBroken && projectId ? <OpenTab projectId={projectId} label={t("banner.profiles.open")} /> : undefined}>
        {catalogBroken ? t("banner.catalog.repair") : t("banner.config.body")}
      </Notice>}
    </>
  );
}

/** Informational notices: nothing is blocked, so they wait under the list. */
export function NoticeFootnote({ state }: { state: ProjectState | null }) {
  if (!state?.enabled) return null;
  const excluded = state.profilesExcluded ?? 0;
  const notices = state.configurationNotices?.length ?? 0;
  if (!excluded && !notices) return null;
  return (
    <footer className="wp-tb-foot">
      {excluded > 0 && <p data-testid="banner-profiles"><span>{t(excluded === 1 ? "banner.profiles.excluded.one" : "banner.profiles.excluded", { n: excluded })}</span>
        <OpenTab quiet projectId={state.projectId} label={t("banner.profiles.open")} /></p>}
      {notices > 0 && <p data-testid="banner-notices"><span>{t("banner.notices.text")}</span></p>}
    </footer>
  );
}
