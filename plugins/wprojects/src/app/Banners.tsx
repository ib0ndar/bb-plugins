// Banners at the top of the Overview list (spec/m2/screens.md sections 4, 8, 9). Order when several
// apply: paused, spawn limit, profiles notice, brain notice, marks error.
import type { ProjectState } from "../types";
import type { CoordinatorControls } from "./Controls";
import { PauseButton } from "./Controls";
import { t } from "./strings";

const box = "mx-3 mt-3 rounded-md border border-border bg-card px-3 py-2 text-xs";

export function Banners(props: {
  state: ProjectState | null;
  configurationError?: string;
  controls: CoordinatorControls;
  hideImplicit?: boolean;
}) {
  const { state, controls } = props;
  if (state?.enabled === false) return null;
  return (
    <>
      {Boolean(props.configurationError || state?.configurationErrors?.length || state?.configurationNotices?.length) && (
        <section className={box} role="alert" data-testid="banner-config">
          <p className="font-medium">{t("banner.config.title")}</p>
          {[...(props.configurationError ? [props.configurationError] : []), ...(state?.configurationErrors ?? []), ...(state?.configurationNotices ?? [])].map((message, index) => (
            <p key={index} className="mt-1 whitespace-pre-wrap break-words [overflow-wrap:anywhere]">{message}</p>
          ))}
          {Boolean(state?.configurationErrors?.length) && <><p className="mt-2">{t("banner.catalog.repair")}</p>
          <code className="block break-all">{t("banner.catalog.command", { projectId: state!.projectId })}</code></>}
        </section>
      )}
      {controls.paused && (
        <section className={box} role="status" data-testid="banner-paused">
          <p className="font-medium">{t("banner.paused.title")}</p>
          <p className="mt-0.5 text-muted-foreground">{t("banner.paused.body")}</p>
          <div className="mt-2">
            <PauseButton controls={controls} />
          </div>
        </section>
      )}
      {state?.rateWindows && (state.rateWindows.spawn.used >= state.rateWindows.spawn.cap) && (
        <section className={box} role="status" data-testid="banner-rate">
          {state.rateWindows.spawn.used >= state.rateWindows.spawn.cap && <p>{t("banner.rate.spawn", { used: state.rateWindows.spawn.used, cap: state.rateWindows.spawn.cap })} {state.rateWindows.spawn.nextAt === null ? t("banner.rate.unavailable") : t("banner.rate.next", { time: new Date(state.rateWindows.spawn.nextAt).toLocaleString() })}</p>}
        </section>
      )}
      {Boolean(state?.reachedCaps?.length) && <section className={box} role="status" data-testid="banner-caps"><p className="font-medium">{t("banner.caps.title")}</p>{state!.reachedCaps!.map(cap => <p className="mt-1 break-words" key={cap.counter}>{t("banner.caps.detail", {...cap,counter:cap.counter === "running children" ? "occupied task slots" : cap.counter})}</p>)}</section>}
      {state?.implicitProfile && !props.hideImplicit && <section className={box} role="status" data-testid="banner-implicit"><p className="font-medium">{t("banner.implicit.title")}</p><p>{t("banner.implicit.body")}</p><code className="block break-all">{t("banner.implicit.command", { projectId: state.projectId })}</code></section>}
      {(state?.profilesExcluded ?? 0) > 0 && (
        <section className={box} role="status" data-testid="banner-profiles">
          <p>{t(state!.profilesExcluded === 1 ? "banner.profiles.excluded.one" : "banner.profiles.excluded", { n: state!.profilesExcluded! })}{" "}{t("banner.profiles.inspect")}{" "}<code className="break-all">{t("banner.profiles.command", { projectId: state!.projectId })}</code></p>
        </section>
      )}

    </>
  );
}
