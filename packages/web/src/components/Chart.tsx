import { useEffect, useRef } from 'react';
import * as echarts from 'echarts';

/** Thin ECharts wrapper: theme-aware, resizes with its container, click events. */
export function Chart({
  option,
  height = 260,
  onClickPoint,
}: {
  option: echarts.EChartsOption;
  height?: number | string;
  onClickPoint?: (params: { value: unknown; name: string; seriesName?: string }) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const chartRef = useRef<echarts.ECharts | null>(null);

  useEffect(() => {
    if (!ref.current) return;
    const dark = document.documentElement.dataset.theme === 'dark';
    const chart = echarts.init(ref.current, dark ? 'dark' : undefined, { renderer: 'canvas' });
    chartRef.current = chart;
    const obs = new ResizeObserver(() => chart.resize());
    obs.observe(ref.current);
    return () => {
      obs.disconnect();
      chart.dispose();
      chartRef.current = null;
    };
  }, []);

  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    chart.setOption(
      { backgroundColor: 'transparent', animationDuration: 300, ...option },
      { notMerge: true },
    );
    if (onClickPoint) {
      chart.off('click');
      chart.on('click', (p) =>
        onClickPoint({ value: p.value, name: String(p.name), seriesName: p.seriesName }),
      );
    }
  }, [option, onClickPoint]);

  return <div ref={ref} style={{ width: '100%', height }} />;
}

export function timeSeriesOption(
  series: { name: string; data: [number, number][] }[],
  opts?: { unit?: string; markLine?: number },
): echarts.EChartsOption {
  return {
    grid: { left: 50, right: 16, top: 28, bottom: 28 },
    tooltip: { trigger: 'axis' },
    legend: series.length > 1 ? { top: 0, type: 'scroll' } : undefined,
    xAxis: { type: 'time' },
    yAxis: { type: 'value', name: opts?.unit },
    series: series.map((s) => ({
      name: s.name,
      type: 'line',
      showSymbol: false,
      smooth: true,
      data: s.data,
      areaStyle: series.length === 1 ? { opacity: 0.12 } : undefined,
      markLine:
        opts?.markLine !== undefined
          ? { silent: true, symbol: 'none', lineStyle: { color: '#dc2626' }, data: [{ yAxis: opts.markLine }] }
          : undefined,
    })),
  };
}

export function barOption(
  items: { name: string; value: number }[],
  opts?: { horizontal?: boolean; unit?: string },
): echarts.EChartsOption {
  const cats = items.map((i) => i.name);
  const vals = items.map((i) => i.value);
  return {
    grid: { left: opts?.horizontal ? 160 : 50, right: 24, top: 16, bottom: 28 },
    tooltip: {},
    xAxis: opts?.horizontal ? { type: 'value' } : { type: 'category', data: cats, axisLabel: { rotate: 25 } },
    yAxis: opts?.horizontal
      ? { type: 'category', data: cats, inverse: true, axisLabel: { width: 150, overflow: 'truncate' } }
      : { type: 'value', name: opts?.unit },
    series: [{ type: 'bar', data: vals, itemStyle: { borderRadius: 4 } }],
  };
}

export function gaugeOption(value: number, name: string, max = 100): echarts.EChartsOption {
  return {
    series: [
      {
        type: 'gauge',
        min: 0,
        max,
        progress: { show: true, width: 12 },
        axisLine: { lineStyle: { width: 12 } },
        axisTick: { show: false },
        splitLine: { show: false },
        axisLabel: { show: false },
        pointer: { show: false },
        anchor: { show: false },
        title: { show: true, offsetCenter: [0, '30%'], fontSize: 12 },
        detail: { valueAnimation: true, formatter: '{value}', fontSize: 22, offsetCenter: [0, 0] },
        data: [{ value: Math.round(value * 10) / 10, name }],
      },
    ],
  };
}
