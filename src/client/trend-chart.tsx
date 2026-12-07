import { useId, useState } from 'react';
import type { VolumeBandPoint } from '../volume-types.js';

interface ChartSeries {
  term: string;
  color: string;
  points: { t: string; value: number | null }[];
  range?: { points: VolumeBandPoint[] };
}
interface LineSample { stamp: number; value: number }
interface BandSample { stamp: number; low: number; high: number }
const validStamp = (value: string) => Number.isFinite(Date.parse(value));
const validBand = (point: VolumeBandPoint): point is VolumeBandPoint & { low: number; high: number } =>
  validStamp(point.t) && point.low !== null && point.high !== null && point.low <= point.high;
export const hasChartPoints = (series: Pick<ChartSeries, 'points' | 'range'>) =>
  series.points.some(point => point.value !== null && validStamp(point.t)) || Boolean(series.range?.points.some(validBand));

interface Point2D { x: number; y: number }

/**
 * Compute Fritsch–Carlson monotone cubic Hermite spline segments (zero overshoot,
 * matching Google Trends' smooth continuous curve). Returns one SVG `C ...`
 * command per adjacent pair so the final unsettled tail can be styled dashed.
 */
export function monotoneSplineSegments(pts: Point2D[]): string[] {
  const n = pts.length;
  if (n < 2) return [];
  const dx: number[] = [];
  const dy: number[] = [];
  const slopes: number[] = [];
  for (let i = 0; i < n - 1; i++) {
    const h = pts[i + 1]!.x - pts[i]!.x;
    const d = pts[i + 1]!.y - pts[i]!.y;
    dx.push(h);
    dy.push(d);
    slopes.push(h === 0 ? 0 : d / h);
  }
  const tangents: number[] = new Array(n).fill(0);
  tangents[0] = slopes[0]!;
  tangents[n - 1] = slopes[n - 2]!;
  for (let i = 1; i < n - 1; i++) {
    const prev = slopes[i - 1]!;
    const next = slopes[i]!;
    if (prev === 0 || next === 0 || Math.sign(prev) !== Math.sign(next)) {
      tangents[i] = 0;
    } else {
      const hPrev = dx[i - 1]!;
      const hNext = dx[i]!;
      tangents[i] = (3 * (hPrev + hNext)) / ((2 * hNext + hPrev) / prev + (hNext + 2 * hPrev) / next);
    }
  }
  for (let i = 0; i < n - 1; i++) {
    const s = slopes[i]!;
    if (s === 0) {
      tangents[i] = 0;
      tangents[i + 1] = 0;
      continue;
    }
    const alpha = tangents[i]! / s;
    const beta = tangents[i + 1]! / s;
    const norm = Math.hypot(alpha, beta);
    if (norm > 3) {
      const scale = 3 / norm;
      tangents[i] = scale * alpha * s;
      tangents[i + 1] = scale * beta * s;
    }
  }
  const cmds: string[] = [];
  for (let i = 0; i < n - 1; i++) {
    const p0 = pts[i]!;
    const p1 = pts[i + 1]!;
    const h = dx[i]!;
    const c1x = p0.x + h / 3;
    const c1y = p0.y + (tangents[i]! * h) / 3;
    const c2x = p1.x - h / 3;
    const c2y = p1.y - (tangents[i + 1]! * h) / 3;
    cmds.push(`C${c1x.toFixed(2)},${c1y.toFixed(2)} ${c2x.toFixed(2)},${c2y.toFixed(2)} ${p1.x.toFixed(2)},${p1.y.toFixed(2)}`);
  }
  return cmds;
}

function segments<T>(points: (T | null)[]): T[][] {
  const lines: T[][] = [];
  let line: T[] = [];
  for (const point of points) {
    if (point === null) {
      if (line.length) lines.push(line);
      line = [];
    } else {
      line.push(point);
    }
  }
  if (line.length) lines.push(line);
  return lines;
}

export function niceCeiling(rawMax: number): number {
  const target = Math.max(4, rawMax * 1.08);
  const stepRaw = target / 4;
  const mag = 10 ** Math.floor(Math.log10(stepRaw));
  const norm = stepRaw / mag;
  const niceStep = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10;
  return niceStep * mag * 4;
}

const tickText = new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 });

export function TrendChart({ series, traffic, label, empty, logLabel, perDay = 'searches/day' }: {
  series: ChartSeries[]; traffic: boolean; label: string; empty: string; logLabel: string; perDay?: string;
}) {
  const gradId = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const [hover, setHover] = useState<{ stamp: number; left: number } | null>(null);
  const curves = series.map(row => {
    const validPoints = row.points
      .filter((point): point is { t: string; value: number } => point.value !== null && validStamp(point.t))
      .map(point => ({ stamp: Date.parse(point.t), value: point.value }))
      .sort((a, b) => a.stamp - b.stamp);
    return {
      ...row,
      pointsList: validPoints,
      bands: segments<BandSample>((row.range?.points ?? []).map(point => validBand(point)
        ? { stamp: Date.parse(point.t), low: point.low, high: point.high } : null)),
    };
  });
  const lines = curves.flatMap(row => row.pointsList);
  const bands = curves.flatMap(row => row.bands.flat());
  const values = [...lines.map(point => point.value), ...bands.flatMap(point => [point.low, point.high])];
  if (!values.length) return <div className="gd-empty"><p>{empty}</p></div>;

  const timestamps = [...lines, ...bands].map(point => point.stamp);
  const start = Math.min(...timestamps), end = Math.max(...timestamps);
  const min = Math.min(...values), max = Math.max(...values);
  const logarithmic = traffic && min > 0 && max / min >= 100;
  const minPower = logarithmic ? Math.floor(Math.log10(min)) : 0;
  const maxPower = logarithmic ? Math.ceil(Math.log10(max)) : 0;
  const powerStep = Math.max(1, Math.ceil((maxPower - minPower) / 5));
  const ceiling = traffic ? niceCeiling(Math.max(1, max)) : 100;
  const logTicks = logarithmic
    ? (() => {
        const list = Array.from({ length: Math.floor((maxPower - minPower) / powerStep) + 1 }, (_, index) => 10 ** (minPower + index * powerStep));
        const top = 10 ** maxPower;
        if (list.at(-1) !== top) list.push(top);
        return list;
      })()
    : [];
  const ticks = logarithmic
    ? logTicks
    : [0, .25, .5, .75, 1].map(fraction => ceiling * fraction);
  const padL = 46, plotW = 606, baseY = 212, plotH = 186;
  const x = (stamp: number) => padL + (stamp - start) / (end - start || 1) * plotW;
  const y = (value: number) => baseY - plotH * (logarithmic ? (Math.log10(value) - minPower) / (maxPower - minPower) : value / ceiling);
  const position = (stamp: number, value: number) => `${x(stamp).toFixed(2)},${y(value).toFixed(2)}`;
  const xTicks = end === start ? [0] : [0, .25, .5, .75, 1];
  const days = (end - start) / 86400000;
  const dateText = (stamp: number) => days < 2 ? new Date(stamp).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
    : new Date(stamp).toLocaleDateString(undefined, days > 366 ? { year: 'numeric', month: 'short' } : { month: 'short', day: 'numeric' });
  const singleLine = curves.length === 1 && bands.length === 0;

  const buckets = [...new Set(series.flatMap(row => [...row.points, ...(row.range?.points ?? [])]
    .map(point => Date.parse(point.t)).filter(stamp => stamp >= start && stamp <= end)))];
  const active = hover && buckets.includes(hover.stamp) ? hover : null;
  const readings = active ? curves.map(row => ({
    term: row.term, color: row.color,
    value: row.pointsList.find(point => point.stamp === active.stamp)?.value,
    band: row.bands.flat().find(point => point.stamp === active.stamp),
  })) : [];
  return <div className="gd-chart-wrap"><svg className="gd-trend-chart" viewBox="0 0 672 252" role="img" aria-label={logarithmic ? label + ' · ' + logLabel : label}>
    {singleLine && <defs>
      <linearGradient id={`gd-area-${gradId}`} x1="0" y1="0" x2="0" y2="1">
        <stop offset="0%" stopColor={curves[0]!.color} stopOpacity="0.16" />
        <stop offset="100%" stopColor={curves[0]!.color} stopOpacity="0" />
      </linearGradient>
    </defs>}
    {logarithmic ? <text x={padL} y="14" className="gd-log-tag">{logLabel}</text> : null}
    {ticks.map((value, idx) => <g key={value}>
      <line x1={padL} x2={padL + plotW} y1={y(value)} y2={y(value)} stroke="var(--gtfa-line)" strokeDasharray={idx === 0 ? undefined : '2 3'} />
      <text x={padL - 10} y={y(value) + 3.5} textAnchor="end">{tickText.format(value)}</text>
    </g>)}
    {curves.map(row => {
      const coords = row.pointsList.map(point => ({ x: x(point.stamp), y: y(point.value) }));
      const splineCmds = monotoneSplineSegments(coords);
      const hasDashedTail = coords.length >= 3;
      const solidCmds = hasDashedTail ? splineCmds.slice(0, -1) : splineCmds;
      const tailCmd = hasDashedTail ? splineCmds.at(-1) : null;
      const fullPath = coords.length > 1 ? `M${coords[0]!.x.toFixed(2)},${coords[0]!.y.toFixed(2)} ${splineCmds.join(' ')}` : '';
      const solidPath = coords.length > 1 && solidCmds.length
        ? `M${coords[0]!.x.toFixed(2)},${coords[0]!.y.toFixed(2)} ${solidCmds.join(' ')}` : '';
      const tailPath = tailCmd
        ? `M${coords.at(-2)!.x.toFixed(2)},${coords.at(-2)!.y.toFixed(2)} ${tailCmd}` : '';
      return <g key={row.term}>
        {row.bands.map((band, index) => {
          const upper = band.map(point => position(point.stamp, point.high));
          const lower = [...band].reverse().map(point => position(point.stamp, point.low));
          const coordinates = [...upper, ...lower];
          return <path key={index} d={'M' + coordinates.join(' L') + ' Z'}
            fill={row.color} fillOpacity=".2" stroke={row.color} strokeWidth="1.2" strokeLinejoin="round" />;
        })}
        {singleLine && fullPath
          ? <path d={`${fullPath} L${coords.at(-1)!.x.toFixed(2)},${baseY} L${coords[0]!.x.toFixed(2)},${baseY} Z`}
            fill={`url(#gd-area-${gradId})`} /> : null}
        {coords.length === 1
          ? <circle cx={coords[0]!.x} cy={coords[0]!.y} r="3" fill={row.color} />
          : <>
            {solidPath ? <path d={solidPath} fill="none" stroke={row.color} strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" /> : null}
            {tailPath ? <path d={tailPath} fill="none" stroke={row.color} strokeWidth="2.2" strokeLinecap="round" strokeDasharray="3 4" strokeOpacity="0.82" /> : null}
          </>}
      </g>;
    })}
    {xTicks.map(fraction => <text key={fraction} x={padL + plotW * fraction} y="238"
      textAnchor={fraction === 0 ? 'start' : fraction === 1 ? 'end' : 'middle'}>{dateText(start + fraction * (end - start))}</text>)}
    {active && <g pointerEvents="none">
      <line x1={x(active.stamp)} x2={x(active.stamp)} y1={baseY - plotH} y2={baseY} stroke="var(--gtfa-muted)" strokeOpacity="0.6" strokeDasharray="3 3" />
      {readings.map(row => row.value != null && <circle key={row.term} cx={x(active.stamp)} cy={y(row.value)}
        r="4" fill="var(--gtfa-surface)" stroke={row.color} strokeWidth="2.2" />)}
    </g>}
    <rect x={padL} y={baseY - plotH} width={plotW} height={plotH} fill="transparent" cursor="crosshair"
      onPointerLeave={() => setHover(null)} onPointerMove={event => {
        const plot = event.currentTarget.getBoundingClientRect();
        const frame = event.currentTarget.ownerSVGElement?.getBoundingClientRect();
        if (!frame || plot.width <= 0 || frame.width <= 0 || !buckets.length) return;
        const target = start + (event.clientX - plot.left) / plot.width * (end - start);
        const stamp = buckets.reduce((a, b) => Math.abs(a - target) <= Math.abs(b - target) ? a : b);
        const left = (plot.left - frame.left + plot.width * (stamp - start) / (end - start || 1)) / frame.width * 100;
        setHover(previous => previous?.stamp === stamp && previous.left === left ? previous : { stamp, left });
      }} />
  </svg>
    {active && <div className="gd-chart-tooltip" role="tooltip" style={active.left < 55
      ? { left: `calc(${active.left}% + 10px)` } : { right: `calc(${100 - active.left}% + 10px)` }}>
      <time>{new Date(active.stamp).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}</time>
      {readings.map(({ term, color, value, band }) => {
        const reading = value != null ? value.toLocaleString()
          : band ? band.low.toLocaleString() + '–' + band.high.toLocaleString() : null;
        return <div key={term}><i style={{ background: color }} /><span>{term}</span>
          <strong>{reading === null ? '—' : traffic ? '≈ ' + reading + ' ' + perDay : reading}</strong></div>;
      })}
    </div>}
  </div>;
}
