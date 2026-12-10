import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { summarizeMileage, type MileageDay, type MileageView } from './running';

const number = new Intl.NumberFormat(undefined, { minimumFractionDigits: 1, maximumFractionDigits: 1 });
const tickNumber = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
const dates = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
const miles = (value: number) => `${number.format(value)} mi`;

function axisTicks(maximum: number) {
  const top = Math.max(1, maximum);
  const roughStep = top / 5;
  const factor = 10 ** Math.floor(Math.log10(roughStep));
  const step = ([1, 2, 2.5, 5, 10].find(value => value >= roughStep / factor) ?? 10) * factor;
  const count = Math.ceil(top / step);
  return Array.from({ length: count + 1 }, (_, index) => index * step);
}

function dateTicks(count: number, width: number) {
  const size = Math.min(count, width >= 720 ? 6 : width >= 450 ? 5 : 3);
  return Array.from({ length: size }, (_, index) => size === 1 ? 0 : Math.round(index * (count - 1) / (size - 1)));
}

function CumulativeLine({ days, width, height, ceiling, selected }: {
  days: MileageDay[];
  width: number;
  height: number;
  ceiling: number;
  selected: number;
}) {
  const x = (index: number) => days.length === 1 ? width / 2 : index / (days.length - 1) * width;
  const y = (index: number) => height * (1 - days[index].total / ceiling);
  const stride = Math.max(1, Math.ceil(days.length / width));
  const last = days.length - 1;
  const points = Array.from({ length: Math.floor(last / stride) + 1 }, (_, index) => index * stride);
  if (last % stride) points.push(last);
  if (selected % stride && selected !== last) points.splice(Math.ceil(selected / stride), 0, selected);
  const path = points.map(index => `${x(index)},${y(index)}`).join(' L');

  return <svg className="running-cumulative-line" viewBox={`0 0 ${width} ${height}`} aria-hidden="true">
    {last > 0 && <path className="running-line-area" d={`M${path} L${width},${height} L0,${height} Z`} />}
    <path className="running-line-path" d={`M${path}`} />
    <line className="running-line-guide" x1={x(selected)} x2={x(selected)} y1={0} y2={height} />
    <circle className="running-line-dot" cx={x(selected)} cy={y(selected)} r={4.5} />
  </svg>;
}

export default function RunningMileage({ days, view, onView }: {
  days: MileageDay[];
  view: MileageView;
  onView: (view: MileageView) => void;
}) {
  const { total, average, daysRun, weeks } = useMemo(() => summarizeMileage(days), [days]);
  const [selected, setSelected] = useState(() => {
    const lastFullWeek = weeks.findLastIndex(week => week.last - week.first === 6);
    return lastFullWeek >= 0 ? lastFullWeek : weeks.length - 1;
  });
  const [size, setSize] = useState({ width: 0, height: 0 });
  const plotRef = useRef<HTMLDivElement>(null);
  const restoreWeekFocus = useRef(false);
  const weekly = view === 'weekly';
  const week = weeks[selected];
  const weekDate = (first: number, last: number) => dates.formatRange(days[first].date, days[last].date);
  const selectionDate = weekDate(week.first, week.last);
  const selectionTotal = weekly ? week.miles : days[week.last].total;
  const visibleCount = Math.max(14, Math.min(26, Math.floor(size.width / 25)));
  const visibleEnd = weeks.length - Math.floor((weeks.length - 1 - selected) / visibleCount) * visibleCount;
  const visibleStart = Math.max(0, visibleEnd - visibleCount);
  const visibleWeeks = weeks.slice(visibleStart, visibleEnd);
  const ticks = axisTicks(weekly ? weeks.reduce((peak, week) => Math.max(peak, week.miles), 0) : total);
  const ceiling = ticks[ticks.length - 1];

  useEffect(() => {
    const plot = plotRef.current;
    if (!plot) return;
    const observer = new ResizeObserver(() => setSize({ width: plot.clientWidth, height: plot.clientHeight }));
    observer.observe(plot);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (restoreWeekFocus.current) {
      plotRef.current?.querySelector<HTMLButtonElement>(`[data-week="${selected}"]`)?.focus({ preventScroll: true });
      restoreWeekFocus.current = false;
    }
  }, [selected]);

  function navigate(event: KeyboardEvent<HTMLElement>) {
    const next = event.key === 'ArrowLeft' ? selected - 1 : event.key === 'ArrowRight' ? selected + 1
      : event.key === 'Home' ? 0 : event.key === 'End' ? weeks.length - 1 : null;
    if (next === null) return;
    event.preventDefault();
    const bounded = Math.max(0, Math.min(weeks.length - 1, next));
    if (bounded !== selected) {
      restoreWeekFocus.current = weekly;
      setSelected(bounded);
    }
  }

  const xCount = weekly ? visibleWeeks.length : days.length;
  const xLabels = dateTicks(xCount, size.width);

  return <>
    <dl className="running-summary" aria-label="Selected range totals">
      <div><dt>Total mileage</dt><dd>{number.format(total)} <span>mi</span></dd></div>
      <div><dt>Weekly average</dt><dd>{average === null ? '—' : <>{number.format(average)} <span>mi</span></>}</dd></div>
      <div><dt>Days run</dt><dd>{daysRun.toLocaleString()}</dd></div>
    </dl>
    <section className="running-chart-card" aria-labelledby="mileage-title">
      <div className="running-chart-header">
        <h2 id="mileage-title">{weekly ? 'Weekly mileage' : 'Cumulative mileage'}</h2>
        <div className="running-view-switch" role="group" aria-label="Mileage view">
          <button type="button" aria-pressed={weekly} onClick={() => onView('weekly')}>Weekly</button>
          <button type="button" aria-pressed={!weekly} onClick={() => onView('cumulative')}>Cumulative</button>
        </div>
      </div>
      {weekly && visibleWeeks.length < weeks.length && <div className="running-week-window">
        <span>Showing {weekDate(visibleWeeks[0].first, visibleWeeks[visibleWeeks.length - 1].last)}</span>
        <div className="running-week-navigation" role="group" aria-label="Chart date window">
          <button type="button" disabled={visibleStart === 0} onClick={() => setSelected(visibleStart - 1)}>Earlier weeks</button>
          <button type="button" disabled={visibleEnd === weeks.length} onClick={() => setSelected(visibleEnd)}>Later weeks</button>
        </div>
      </div>}
      <figure className="running-figure" aria-labelledby="mileage-title">
        <figcaption>Miles</figcaption>
        <div className="running-chart-body">
          <div className="running-y-labels" aria-hidden="true">
            {ticks.map((value, index) => <span key={index} style={index === ticks.length - 1 ? undefined : { bottom: `${value / ceiling * 100}%` }}>
              {tickNumber.format(value)}
            </span>)}
          </div>
          <div ref={plotRef} className="running-plot">
            <div className="running-gridlines" aria-hidden="true">
              {ticks.map((value, index) => <span key={index} style={{ bottom: `${value / ceiling * 100}%` }} />)}
            </div>
            {weekly ? <div className="running-week-columns" role="group" aria-label="Select a week" onKeyDown={navigate}>
              {visibleWeeks.map((entry, index) => {
                const position = visibleStart + index;
                const label = weekDate(entry.first, entry.last);
                return <button key={entry.first} type="button" data-week={position} tabIndex={position === selected ? 0 : -1}
                  aria-pressed={position === selected} aria-label={`${label}, ${miles(entry.miles)}, ${entry.daysRun} ${entry.daysRun === 1 ? 'day' : 'days'} run`}
                  onClick={() => setSelected(position)}>
                  <span aria-hidden="true" style={{ height: `${entry.miles / ceiling * 100}%` }} />
                </button>;
              })}
            </div> : <>
              {size.width > 0 && size.height > 0 && <CumulativeLine days={days} width={size.width} height={size.height} ceiling={ceiling} selected={week.last} />}
              <button type="button" className="running-line-target" aria-label="Inspect cumulative miles by week"
                aria-describedby="running-week-detail" onKeyDown={navigate} onClick={event => {
                  if (event.detail === 0) return;
                  const bounds = event.currentTarget.getBoundingClientRect();
                  const index = Math.max(0, Math.min(days.length - 1, Math.round((event.clientX - bounds.left) / bounds.width * (days.length - 1))));
                  setSelected(weeks.findIndex(entry => index <= entry.last));
                }} />
            </>}
          </div>
          <div className="running-x-labels" aria-hidden="true">
            {xLabels.map((index, position) => {
              const location = position === 0 ? 0 : position === xLabels.length - 1 ? 100
                : weekly ? (index + 0.5) / xCount * 100 : index / (xCount - 1) * 100;
              return <span key={index} style={{ left: `${location}%` }}>{dates.format(days[weekly ? visibleWeeks[index].first : index].date)}</span>;
            })}
          </div>
        </div>
      </figure>
      <div className="running-selection">
        <dl id="running-week-detail" className="running-selection-values" aria-live="polite" aria-atomic="true">
          <div><dt className="running-visually-hidden">Selected week</dt><dd>{selectionDate}
            {week.last - week.first < 6 && <span className="running-selection-label">Partial week</span>}</dd></div>
          <div><dt>{weekly ? 'Miles this week' : 'Cumulative miles'}</dt><dd>{miles(selectionTotal)}</dd></div>
          <div><dt>Days run</dt><dd>{week.daysRun}</dd></div>
        </dl>
        <div className="running-week-navigation" role="group" aria-label="Browse weeks">
          <button type="button" aria-label="Previous week" disabled={selected === 0} onClick={() => setSelected(selected - 1)}>‹</button>
          <button type="button" aria-label="Next week" disabled={selected === weeks.length - 1} onClick={() => setSelected(selected + 1)}>›</button>
        </div>
      </div>
      {total === 0 && <p className="running-no-mileage">No runs recorded in this period.</p>}
    </section>
  </>;
}
