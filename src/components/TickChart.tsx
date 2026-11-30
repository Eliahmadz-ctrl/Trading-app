import { useEffect, useRef } from 'react';
import type { Tick } from '../lib/types';

interface Props {
  ticks: Tick[];
  threshold: number | null;
  condition: string;
}

export default function TickChart({ ticks, threshold, condition }: Props) {
  const ref = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    canvas.width = w * dpr;
    canvas.height = h * dpr;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, w, h);

    const data = ticks.slice(-120);
    if (data.length < 2) {
      ctx.fillStyle = '#5f7396';
      ctx.font = '12px sans-serif';
      ctx.fillText('Waiting for ticks…', 12, 24);
      return;
    }

    const quotes = data.map((t) => t.quote);
    let min = Math.min(...quotes);
    let max = Math.max(...quotes);
    if (threshold !== null && (condition === 'below' || condition === 'above')) {
      min = Math.min(min, threshold);
      max = Math.max(max, threshold);
    }
    const pad = (max - min) * 0.12 || 1;
    min -= pad; max += pad;
    const x = (i: number) => (i / (data.length - 1)) * (w - 16) + 8;
    const y = (v: number) => h - 10 - ((v - min) / (max - min)) * (h - 20);

    // Grid
    ctx.strokeStyle = 'rgba(143,163,191,0.12)';
    ctx.lineWidth = 1;
    for (let i = 1; i < 4; i++) {
      const gy = (h / 4) * i;
      ctx.beginPath(); ctx.moveTo(0, gy); ctx.lineTo(w, gy); ctx.stroke();
    }

    // Threshold line
    if (threshold !== null && (condition === 'below' || condition === 'above')) {
      ctx.strokeStyle = '#f59e0b';
      ctx.setLineDash([6, 4]);
      ctx.beginPath(); ctx.moveTo(0, y(threshold)); ctx.lineTo(w, y(threshold)); ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = '#f59e0b';
      ctx.font = '11px sans-serif';
      ctx.fillText(`Threshold ${threshold}`, 8, y(threshold) - 5);
    }

    // Line
    ctx.strokeStyle = '#22d3ee';
    ctx.lineWidth = 1.8;
    ctx.beginPath();
    data.forEach((t, i) => {
      if (i === 0) ctx.moveTo(x(i), y(t.quote));
      else ctx.lineTo(x(i), y(t.quote));
    });
    ctx.stroke();

    // Fill under line
    ctx.lineTo(x(data.length - 1), h - 10);
    ctx.lineTo(x(0), h - 10);
    ctx.closePath();
    const grad = ctx.createLinearGradient(0, 0, 0, h);
    grad.addColorStop(0, 'rgba(34,211,238,0.18)');
    grad.addColorStop(1, 'rgba(34,211,238,0)');
    ctx.fillStyle = grad;
    ctx.fill();

    // Last point
    const last = data[data.length - 1];
    ctx.fillStyle = '#22d3ee';
    ctx.beginPath(); ctx.arc(x(data.length - 1), y(last.quote), 3.5, 0, Math.PI * 2); ctx.fill();

    ctx.fillStyle = '#8fa3bf';
    ctx.font = '11px sans-serif';
    ctx.fillText(`Min ${min.toFixed(2)}`, 8, h - 4);
    ctx.fillText(`Max ${max.toFixed(2)}`, w - 70, 14);
  }, [ticks, threshold, condition]);

  return <canvas ref={ref} className="chart" aria-label="Live tick chart" />;
}
