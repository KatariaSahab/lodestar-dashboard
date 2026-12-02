import { useMemo } from 'react';
import { LineChart, Line, BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer } from 'recharts';
import { useTranslation } from 'react-i18next';

const MAX_POINTS = 240; // Orcatech logs every 1-5 min; 90 days can be 20k+ rows

/**
 * Downsample normalized readings (oldest -> newest) into at most MAX_POINTS buckets.
 * Rain: rain_mm is per-reading (not cumulative), so a bucket's value is the rain that fell in it.
 * Level: plot an actual reading (the bucket's last), not an average.
 */
function downsample(rows, isRain) {
  const key = isRain ? 'rain_mm' : 'water_level';
  const valid = rows.filter((r) => r.date_time && r[key] != null);
  if (valid.length === 0) return [];
  const size = Math.max(1, Math.ceil(valid.length / MAX_POINTS));
  const out = [];
  for (let i = 0; i < valid.length; i += size) {
    const bucket = valid.slice(i, i + size);
    const last = bucket[bucket.length - 1];
    const value = isRain ? bucket.reduce((sum, r) => sum + r[key], 0) : last[key];
    out.push({ t: new Date(last.date_time).getTime(), value: Math.round(value * 100) / 100 });
  }
  return out;
}

export default function SensorChart({ data, type, rangeKey }) {
  const { t } = useTranslation();
  const isRain = type === 'rain_gauge';
  const points = useMemo(() => downsample(data || [], isRain), [data, isRain]);

  if (points.length < 2) return null;

  const shortRange = rangeKey === '24h';
  const fmtTick = (ms) =>
    new Date(ms).toLocaleString([], shortRange
      ? { hour: '2-digit', minute: '2-digit' }
      : { day: 'numeric', month: 'short' });
  const unit = 'mm';
  const label = isRain ? t('maps.rainfall', 'Rainfall') : t('maps.water_level', 'Water Level');
  const Chart = isRain ? BarChart : LineChart;

  return (
    <div style={{ marginBottom: '14px' }}>
      <div style={{ fontSize: '12px', fontWeight: 'bold', color: 'var(--text-main)', marginBottom: '6px' }}>
        📈 {label} ({unit})
      </div>
      <div style={{ width: '100%', height: 180, border: '1px solid var(--border-color)', borderRadius: '8px', padding: '8px 4px 0 0' }}>
        <ResponsiveContainer>
          <Chart data={points} margin={{ top: 4, right: 8, left: -8, bottom: 0 }}>
            <CartesianGrid strokeDasharray="3 3" stroke="var(--border-color)" />
            <XAxis
              dataKey="t"
              type="number"
              scale="time"
              domain={['dataMin', 'dataMax']}
              tickFormatter={fmtTick}
              tick={{ fontSize: 10, fill: 'var(--text-muted)' }}
              minTickGap={24}
            />
            <YAxis tick={{ fontSize: 10, fill: 'var(--text-muted)' }} domain={isRain ? [0, 'auto'] : ['auto', 'auto']} />
            <Tooltip
              labelFormatter={(ms) => new Date(ms).toLocaleString()}
              formatter={(v) => [`${v} ${unit}`, label]}
              contentStyle={{ fontSize: 11 }}
            />
            {isRain ? (
              <Bar dataKey="value" fill="var(--primary)" isAnimationActive={false} />
            ) : (
              <Line type="monotone" dataKey="value" stroke="var(--primary)" strokeWidth={2} dot={false} isAnimationActive={false} />
            )}
          </Chart>
        </ResponsiveContainer>
      </div>
    </div>
  );
}
