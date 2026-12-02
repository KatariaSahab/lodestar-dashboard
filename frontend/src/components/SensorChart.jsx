import { useMemo } from 'react';
import { LineChart, Line, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer } from 'recharts';
import { useTranslation } from 'react-i18next';

const MAX_POINTS = 240; // Orcatech logs every 1-5 min; 90 days can be 20k+ rows

/**
 * Downsample normalized readings (oldest -> newest) into at most MAX_POINTS buckets.
 * Rain: daily_rain_mm is a running total that resets each day, so take the bucket max.
 * Level: take the bucket mean.
 */
function downsample(rows, isRain) {
  const valid = rows.filter((r) => r.date_time && (isRain ? r.daily_rain_mm : r.water_level) != null);
  if (valid.length === 0) return [];
  const size = Math.max(1, Math.ceil(valid.length / MAX_POINTS));
  const out = [];
  for (let i = 0; i < valid.length; i += size) {
    const bucket = valid.slice(i, i + size);
    const vals = bucket.map((r) => (isRain ? r.daily_rain_mm : r.water_level));
    const value = isRain
      ? Math.max(...vals)
      : vals.reduce((a, b) => a + b, 0) / vals.length;
    out.push({ t: new Date(bucket[bucket.length - 1].date_time).getTime(), value: Number(value.toFixed(2)) });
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
  const unit = isRain ? 'mm' : 'm';
  const label = isRain ? t('maps.daily_rain', 'Daily Rain') : t('maps.water_level', 'Water Level');

  return (
    <div style={{ marginBottom: '14px' }}>
      <div style={{ fontSize: '12px', fontWeight: 'bold', color: 'var(--text-main)', marginBottom: '6px' }}>
        📈 {label} ({unit})
      </div>
      <div style={{ width: '100%', height: 180, border: '1px solid var(--border-color)', borderRadius: '8px', padding: '8px 4px 0 0' }}>
        <ResponsiveContainer>
          <LineChart data={points} margin={{ top: 4, right: 8, left: -12, bottom: 0 }}>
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
            <Line
              type={isRain ? 'stepAfter' : 'monotone'}
              dataKey="value"
              stroke="var(--primary)"
              strokeWidth={2}
              dot={false}
              isAnimationActive={false}
            />
          </LineChart>
        </ResponsiveContainer>
      </div>
    </div>
  );
}
