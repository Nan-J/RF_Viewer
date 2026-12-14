'use strict';

const viridis = ['#440154', '#472d7b', '#3b528b', '#2c728e', '#21918c', '#28ae80', '#5ec962', '#addc30', '#fde725'];
const viridisTable = colorTable(viridis);

function colorTable(colors) {
  const stops = colors.map(hex => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16)));
  return Array.from({ length: 256 }, (_, i) => {
    const pos = i / 255 * (stops.length - 1);
    const k = Math.min(Math.floor(pos), stops.length - 2);
    return stops[k].map((val, j) => Math.round(val + (stops[k + 1][j] - val) * (pos - k)));
  });
}

function makeTicks(low, high, target) {
  const raw = (high - low) / target;
  const magnitude = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 5, 10].find(k => k * magnitude >= raw) * magnitude;
  const values = [];
  for (let i = Math.ceil(low / step - 1e-8); i <= Math.floor(high / step + 1e-8); i++) {
    values.push(i * step);
  }
  return { values, step };
}

function numberLabel(value, step) {
  if ((Math.abs(value) >= 1e7 || (step < 1e-5 && value !== 0))) return value.toExponential(1);
  return value.toFixed(Math.min(8, Math.max(0, -Math.floor(Math.log10(step) + 1e-8))));
}

function timeScale(seconds) {
  if (seconds >= 1) return [1, 's'];
  if (seconds >= 0.001) return [1000, 'ms'];
  if (seconds >= 1e-6) return [1e6, 'μs'];
  return [1e9, 'ns'];
}

function geometry(canvas) {
  const w = canvas.clientWidth, h = canvas.clientHeight;
  const compact = w < 550;
  const left = compact ? 48 : 62, right = w - (compact ? 59 : 78);
  return { w, h, left, right, top: 9, bottom: h - (canvas.id === 'stft' ? 35 : 8) };
}

function plotClip(ctx, g) {
  ctx.beginPath();
  ctx.rect(g.left, g.top, g.right - g.left, g.bottom - g.top);
  ctx.clip();
}

function frequencyLimits(view, fs) {
  if (view === 'positive') return [0, fs / 2];
  if (view === 'shift') return [-fs / 2, fs / 2];
  return [0, fs];
}

function drawFrequencyBand(ctx, img, stft, band, offset, fs, x, y) {
  const left = x(stft.firstTime), low = band.low + offset;
  const top = y((low + stft.freqStep * band.rows) * fs), bottom = y(low * fs);
  const visibleTop = y((band.high + offset) * fs);
  // Crop a partial final group to its true extent on each axis.
  ctx.save();
  ctx.beginPath();
  ctx.rect(left, visibleTop, x(stft.endTime) - left, bottom - visibleTop);
  ctx.clip();
  ctx.drawImage(img, 0, stft.rows - band.row - band.rows, stft.cols, band.rows,
    left, top, x(stft.firstTime + stft.timeStep * stft.cols) - left, bottom - top);
  ctx.restore();
}

// Use the same cell edges as drawFrequencyBand, including partial final groups.
function spectrumReadout(spec, time, frequency, view) {
  if (!spec || time < spec.firstTime || time >= spec.endTime) return '';
  const col = Math.floor((time - spec.firstTime) / spec.timeStep);
  const band = view === 'native'
    ? (frequency < spec.positive.high ? spec.positive : spec.negative)
    : (frequency < spec.positive.low ? spec.negative : spec.positive);
  if (view === 'native' && band === spec.negative) frequency -= 1;
  if (frequency < band.low || frequency >= band.high) return '';
  const row = band.row + Math.floor((frequency - band.low) / spec.freqStep);
  const value = spec[spec.mode][row * spec.cols + col];
  return spec.mode === 'ln' ? '  ·  ln|X| ' + value.toFixed(3) : '  ·  ' + value.toFixed(2) + ' dB';
}

function line(ctx, x1, y1, x2, y2) {
  ctx.beginPath();
  ctx.moveTo(x1, y1);
  ctx.lineTo(x2, y2);
  ctx.stroke();
}

// A shared positive divisor commutes with extrema, RMS and mean magnitude.
// Scale the display samples once without touching raw traces or relative PSD.
function scaleTrace(trace, divisor) {
  if (divisor === 1) return trace;
  const scale = values => values.map(v => v / divisor);
  const series = trace.series.map(s => s.values ? { values: scale(s.values) }
    : { min: scale(s.min), max: scale(s.max) });
  return { ...trace, series };
}

function seriesMax(series) {
  let bound = 0;
  for (const values of series.values ? [series.values] : [series.min, series.max]) {
    for (const value of values) bound = Math.max(bound, Math.abs(value));
  }
  return bound;
}

function drawSeries(ctx, trace, series, x, y, color, alpha, block) {
  ctx.strokeStyle = ctx.fillStyle = color;
  ctx.globalAlpha = alpha;
  ctx.beginPath();
  if (series.values) {
    const values = series.values;
    if (block > 1) ctx.moveTo(x(trace.left), y(values[0]));
    for (let i = 0; i < values.length; i++) {
      ctx.lineTo(x(trace.time[i]), y(values[i]));
    }
    if (block > 1) ctx.lineTo(x(trace.right), y(values[values.length - 1]));
    ctx.stroke();
    if (values.length <= 64) {
      for (let i = 0; i < values.length; i++) {
        ctx.beginPath();
        ctx.arc(x(trace.time[i]), y(values[i]), 1.6, 0, 2 * Math.PI);
        ctx.fill();
      }
    }
  } else {
    for (let i = 0; i < trace.time.length; i++) {
      const px = x(trace.time[i]);
      const top = y(series.max[i]), bottom = y(series.min[i]);
      ctx.moveTo(px, top);
      ctx.lineTo(px, Math.max(top + .7, bottom));
    }
    ctx.stroke();
  }
  ctx.globalAlpha = 1;
}

class RFCharts {
  constructor(onZoom, onReset, onCursor) {
    this.canvases = [...document.querySelectorAll('.plot canvas')];
    this.onZoom = onZoom;
    this.onReset = onReset;
    this.onCursor = onCursor;
    this.markers = [];
    const observer = new ResizeObserver(() => this.schedule());
    for (const canvas of this.canvases) {
      observer.observe(canvas);
      const cross = document.createElement('div'), brush = document.createElement('div');
      cross.className = 'crosshair'; brush.className = 'brush';
      cross.hidden = brush.hidden = true;
      canvas.parentElement.append(cross, brush);
      this.markers.push({ canvas, cross, brush });
      this.bindPointer(canvas);
    }
    new MutationObserver(() => this.schedule()).observe(document.body, { attributes: true, attributeFilter: ['class', 'style'] });
  }

  setView(data, style) {
    this.data = data;
    this.style = style;
    this.clearMarkers();
    this.schedule();
  }

  schedule() {
    if (this.frame) return;
    this.frame = requestAnimationFrame(() => { this.frame = null; this.draw(); });
  }

  clearMarkers() {
    for (const { cross, brush } of this.markers) cross.hidden = brush.hidden = true;
    this.onCursor('');
  }

  bindPointer(canvas) {
    const position = e => {
      const rect = canvas.getBoundingClientRect(), g = geometry(canvas);
      const fraction = (e.clientX - rect.left - g.left) / (g.right - g.left);
      const py = e.clientY - rect.top;
      return { x: Math.max(0, Math.min(1, fraction)), y: (g.bottom - py) / (g.bottom - g.top),
        inside: fraction >= 0 && fraction <= 1 && py >= g.top && py <= g.bottom };
    };
    canvas.addEventListener('pointerdown', e => {
      if (e.button !== 0 || !this.data || !position(e).inside) return;
      this.drag = { id: e.pointerId, x: position(e).x };
      canvas.setPointerCapture(e.pointerId);
    });
    canvas.addEventListener('pointermove', e => {
      if (!this.data) return;
      const pos = position(e);
      if (!pos.inside && !this.drag) { this.clearMarkers(); return; }
      for (const { canvas: c, cross, brush } of this.markers) {
        const g = geometry(c), width = g.right - g.left;
        cross.hidden = false;
        Object.assign(cross.style, { left: (g.left + pos.x * width) + 'px', top: g.top + 'px', height: (g.bottom - g.top) + 'px' });
        if (this.drag) {
          brush.hidden = false;
          Object.assign(brush.style, { left: (g.left + Math.min(pos.x, this.drag.x) * width) + 'px',
            width: (Math.abs(pos.x - this.drag.x) * width) + 'px', top: g.top + 'px', height: (g.bottom - g.top) + 'px' });
        }
      }
      const { start, stop } = this.data.params;
      const time = start + pos.x * (stop - start);
      const sample = Math.min(stop - 1, Math.floor(time));
      let readout = (sample / (this.style.fs * 1000)).toFixed(6) + ' ms  ·  采样点 ' + sample.toLocaleString();
      if (canvas.id === 'stft') {
        const { frequencyView, fs, fc } = this.style;
        const [low, high] = frequencyLimits(frequencyView, fs);
        let frequency = low + pos.y * (high - low);
        const level = spectrumReadout(this.data.stft, time, frequency / fs, frequencyView);
        if (frequencyView === 'native' && frequency >= fs / 2) frequency -= fs;
        readout += '  ·  ' + (fc === null ? '基带频偏 ' + frequency.toFixed(4)
          : '射频 ' + (fc + frequency).toFixed(4)) + ' MHz' + level;
      }
      this.onCursor(readout);
    });
    canvas.addEventListener('pointerup', e => {
      if (this.drag?.id !== e.pointerId) return;
      const from = this.drag.x, to = position(e).x, g = geometry(canvas);
      this.drag = null;
      canvas.releasePointerCapture(e.pointerId);
      this.clearMarkers();
      if (Math.abs(to - from) * (g.right - g.left) < 5) return;
      const { start, stop } = this.data.params;
      const low = Math.floor(start + Math.min(from, to) * (stop - start));
      const high = Math.ceil(start + Math.max(from, to) * (stop - start));
      if (high > low) this.onZoom(low, high);
    });
    canvas.addEventListener('pointerleave', () => { if (!this.drag) this.clearMarkers(); });
    canvas.addEventListener('lostpointercapture', () => { this.drag = null; this.clearMarkers(); });
    canvas.addEventListener('dblclick', this.onReset);
  }

  heatImage(spec, low, high) {
    if (this.heat?.spec === spec && this.heat.low === low && this.heat.high === high) return this.heat.canvas;
    const values = spec[spec.mode];
    const canvas = document.createElement('canvas');
    canvas.width = spec.cols; canvas.height = spec.rows;
    const ctx = canvas.getContext('2d'), pixels = ctx.createImageData(spec.cols, spec.rows);
    for (let row = 0; row < spec.rows; row++) {
      for (let col = 0; col < spec.cols; col++) {
        const value = values[row * spec.cols + col];
        const fraction = high > low ? (value - low) / (high - low) : 0.5;
        const color = viridisTable[Math.max(0, Math.min(255, Math.round(fraction * 255)))];
        const index = ((spec.rows - 1 - row) * spec.cols + col) * 4;
        pixels.data[index] = color[0]; pixels.data[index + 1] = color[1];
        pixels.data[index + 2] = color[2]; pixels.data[index + 3] = 255;
      }
    }
    ctx.putImageData(pixels, 0, 0);
    this.heat = { spec, low, high, canvas };
    return canvas;
  }

  draw() {
    if (!this.data) return;
    const { wave, env, stft, params } = this.data;
    const { channel, fs, frequencyView } = this.style;
    const css = getComputedStyle(document.body);
    const color = (variable, fallback) => css.getPropertyValue(variable).trim() || fallback;
    const ink = color('--vscode-editor-foreground', '#c7d0d9');
    const muted = color('--vscode-descriptionForeground', '#98a5ae');
    const channels = channel === 'both' ? [0, 1] : [channel === 'i' ? 0 : 1];
    const span = params.stop - params.start, sampleRate = fs * 1e6;
    const [factor, unit] = timeScale(span / sampleRate);
    const full = this.style.colorRange === 'full';
    const low = full ? stft?.fullMin : stft?.autoMin;
    const high = full ? stft?.fullMax : stft?.autoMax;

    for (const canvas of this.canvases) {
      const g = geometry(canvas);
      if (g.right <= g.left || g.bottom <= g.top) continue;
      const dpr = window.devicePixelRatio || 1;
      const width = Math.round(g.w * dpr), height = Math.round(g.h * dpr);
      if (canvas.width !== width || canvas.height !== height) { canvas.width = width; canvas.height = height; }
      const ctx = canvas.getContext('2d');
      ctx.setTransform(width / g.w, 0, 0, height / g.h, 0, 0);
      ctx.clearRect(0, 0, g.w, g.h);
      ctx.font = '11px ' + (css.fontFamily || 'sans-serif');
      const isHeat = canvas.id === 'stft', isWave = canvas.id === 'wave';
      let yMin = 0, yMax;
      if (isHeat) { [yMin, yMax] = frequencyLimits(frequencyView, fs); }
      else if (isWave) {
        yMax = Math.max(...channels.map(i => seriesMax(wave.series[i]))) * 1.08 || 1;
        yMin = -yMax;
      } else { yMax = seriesMax(env.series[0]) * 1.08 || 1; }
      const x = n => g.left + (n - params.start) / span * (g.right - g.left);
      const y = v => g.bottom - (v - yMin) / (yMax - yMin) * (g.bottom - g.top);
      const xticks = makeTicks(params.start / sampleRate * factor, params.stop / sampleRate * factor,
        Math.max(2, Math.floor((g.right - g.left) / 85)));
      // Five target intervals keep a nonzero tick on each side of symmetric I/Q axes.
      const yticks = makeTicks(yMin, yMax, 5);

      if (isHeat && stft) {
        const img = this.heatImage(stft, low, high);
        ctx.save();
        plotClip(ctx, g);
        ctx.imageSmoothingEnabled = false;
        drawFrequencyBand(ctx, img, stft, stft.positive, 0, fs, x, y);
        if (frequencyView !== 'positive') {
          const offset = frequencyView === 'native' ? 1 : 0;
          drawFrequencyBand(ctx, img, stft, stft.negative, offset, fs, x, y);
        }
        ctx.restore();
      }

      ctx.strokeStyle = muted; ctx.fillStyle = muted; ctx.lineWidth = .7;
      for (const value of xticks.values) {
        const px = x(value / factor * sampleRate);
        ctx.globalAlpha = .24;
        line(ctx, px, g.top, px, g.bottom);
        ctx.globalAlpha = 1;
        if (isHeat) {
          ctx.textAlign = 'center'; ctx.textBaseline = 'top';
          ctx.fillText(numberLabel(value, xticks.step), px, g.bottom + 4);
        }
      }
      for (const value of yticks.values) {
        const py = y(value);
        ctx.globalAlpha = .24;
        line(ctx, g.left, py, g.right, py);
        ctx.globalAlpha = 1; ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
        ctx.fillText(numberLabel(value, yticks.step), g.left - 7, py);
      }
      ctx.globalAlpha = .6;
      line(ctx, g.left, g.top, g.left, g.bottom);
      line(ctx, g.left, g.bottom, g.right, g.bottom);
      ctx.globalAlpha = 1;

      if (!isHeat) {
        ctx.save(); plotClip(ctx, g); ctx.lineWidth = 1;
        if (isWave) {
          for (const idx of channels) {
            drawSeries(ctx, wave, wave.series[idx], x, y, color(idx ? '--q' : '--i', ink),
              channels.length === 2 ? .76 : 1, 1);
          }
        } else drawSeries(ctx, env, env.series[0], x, y, color('--env', ink), 1, params.envBlock);
        ctx.restore();
      } else {
        if (frequencyView === 'shift') {
          ctx.save(); ctx.strokeStyle = '#d8e0e7'; ctx.setLineDash([3, 4]); ctx.globalAlpha = .65;
          line(ctx, g.left, y(0), g.right, y(0)); ctx.restore();
        }
        if (stft) {
          const left = g.right + 10, barWidth = 9;
          const grad = ctx.createLinearGradient(0, g.bottom, 0, g.top);
          viridis.forEach((v, i) => grad.addColorStop(i / (viridis.length - 1), v));
          ctx.fillStyle = low === high ? viridis[4] : grad;
          ctx.fillRect(left, g.top, barWidth, g.bottom - g.top);
          ctx.fillStyle = muted; ctx.textAlign = 'left'; ctx.textBaseline = 'middle';
          for (const p of low === high ? [.5] : [0, .5, 1]) {
            ctx.fillText((low + p * (high - low)).toFixed(1), left + barWidth + 4, g.bottom - p * (g.bottom - g.top));
          }
          ctx.fillText(stft.mode === 'ln' ? 'ln|X|' : 'dB', left, g.bottom + 13);
        } else {
          ctx.fillStyle = muted; ctx.textAlign = 'center';
          ctx.fillText('此时段没有 STFT 帧', (g.left + g.right) / 2, (g.top + g.bottom) / 2);
        }
        ctx.fillStyle = ink; ctx.textAlign = 'center'; ctx.textBaseline = 'bottom';
        ctx.fillText('时间（' + unit + '）', (g.left + g.right) / 2, g.h);
      }
    }
  }
}
