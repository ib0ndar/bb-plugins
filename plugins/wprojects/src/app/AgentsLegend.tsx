import { ChevronRight } from 'lucide-react';
import { useId } from 'react';
import { useUi } from './hooks';
import { overviewStore } from './store';
import { StatusMark, STATE_WORD } from './StatusMark';
import type { RunningSlots } from './pulse-model';
import { t } from './strings';
import './agents-legend.css';

export function AgentsLegend({coordinatorId, running}: {coordinatorId: string; running?: RunningSlots}) {
  const store = overviewStore(coordinatorId);
  const {legendOpen} = useUi(store);
  const id = useId();
  return <section className="wp-agents-legend">
    <button type="button" aria-expanded={!!legendOpen} aria-controls={id} onClick={() => store.toggleLegend()}>
      <ChevronRight size={14} aria-hidden="true" style={{transform: legendOpen ? 'rotate(90deg)' : undefined}}/>{t('legend.title')}
    </button>
    {legendOpen && <div id={id}>
      <dl>{(Object.keys(STATE_WORD) as (keyof typeof STATE_WORD)[]).map(state => <div key={state}>
        <dt><span aria-hidden="true"><StatusMark state={state}/></span>{t(STATE_WORD[state])}</dt><dd>{t(`legend.${state}`)}</dd>
      </div>)}</dl>
      <p>{t('legend.unread')}</p><p>{t('legend.earlier')}</p>
      {running?.cap !== undefined && <p>{t('legend.running', {used: running.used, cap: running.cap})}</p>}
    </div>}
  </section>;
}
