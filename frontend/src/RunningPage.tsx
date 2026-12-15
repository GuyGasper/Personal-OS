import ShoeRotation from './ShoeRotation';
import DateRangePicker from './DateRangePicker';
import RunningMileage from './RunningMileage';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  DEFAULT_MILEAGE_DAYS, loadRunningMileage, parseMileageDate, recentMileageRange,
  type MileageDay, type MileageRange, type MileageView,
} from './running';
import './RunningPage.css';

const dates = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
type RangeChoice = 30 | 90 | 'custom';
type MileageState =
  | { key: string; state: 'loading' }
  | { key: string; state: 'error'; message: string }
  | { key: string; state: 'ready'; days: MileageDay[]; refreshing: boolean };

export default function RunningPage() {
  const [{ range, choice }, setWindow] = useState<{ range: MileageRange; choice: RangeChoice }>(() => ({
    range: recentMileageRange(DEFAULT_MILEAGE_DAYS), choice: DEFAULT_MILEAGE_DAYS,
  }));
  const [view, setView] = useState<MileageView>('weekly');
  const [mileage, setMileage] = useState<MileageState>({ key: '', state: 'loading' });
  const activeRequest = useRef<AbortController | null>(null);
  const key = `${range.startDate}/${range.endDate}`;

  const load = useCallback(async () => {
    activeRequest.current?.abort();
    const controller = new AbortController();
    activeRequest.current = controller;
    setMileage(previous => previous.key === key && previous.state === 'ready'
      ? { ...previous, refreshing: true } : { key, state: 'loading' });
    const timeout = globalThis.setTimeout(() => controller.abort(), 30_000);
    try {
      const days = await loadRunningMileage(controller.signal, range);
      if (activeRequest.current === controller) setMileage({ key, state: 'ready', days, refreshing: false });
    } catch (error) {
      if (activeRequest.current === controller) setMileage({ key, state: 'error', message: controller.signal.aborted
        ? 'Loading your mileage took too long. Please try again.'
        : error instanceof Error ? error.message : 'Your mileage could not be loaded. Please try again.' });
    } finally {
      globalThis.clearTimeout(timeout);
      if (activeRequest.current === controller) activeRequest.current = null;
    }
  }, [key, range]);

  useEffect(() => {
    void load();
    return () => { activeRequest.current?.abort(); activeRequest.current = null; };
  }, [load]);

  function changeRange(next: MileageRange, nextChoice: RangeChoice) {
    const sameRange = range.startDate === next.startDate && range.endDate === next.endDate;
    setWindow({ range: sameRange ? range : next, choice: nextChoice });
  }

  const current = mileage.key === key ? mileage : { state: 'loading' } as const;
  return <div className="running-page">
    <div className="running-overview">
      <div>
        <h1>Running</h1>
        <p className="running-date-label">{dates.formatRange(parseMileageDate(range.startDate)!, parseMileageDate(range.endDate)!)}</p>
      </div>
      <div className="running-date-controls" role="group" aria-label="Date range">
        {([30, 90] as const).map(count => <button key={count} type="button" className="running-range-button"
          aria-pressed={choice === count} onClick={() => changeRange(recentMileageRange(count), count)}>Last {count} days</button>)}
        <DateRangePicker value={range} selected={choice === 'custom'} onChange={value => changeRange(value, 'custom')} />
      </div>
    </div>
    {current.state === 'ready' ? <>
      <RunningMileage key={key} days={current.days} view={view} onView={setView} />
      <div className="running-actions">
        <span>Imported from Strava · Runs only · Dates in your local time</span>
        <button type="button" className="text-button" disabled={current.refreshing} onClick={() => void load()}>
          {current.refreshing ? 'Refreshing mileage…' : 'Refresh mileage'}
        </button>
      </div>
    </> : <section className="running-access" aria-label="Mileage status" aria-busy={current.state === 'loading'}>
      {current.state === 'loading' ? <p role="status">Loading your imported mileage…</p> : <>
        <p role="alert" className="running-error">{current.message}</p>
        <button type="button" className="primary-button retry-mileage" onClick={() => void load()}>Try again</button>
      </>}
    </section>}
    <ShoeRotation />
  </div>;
}
