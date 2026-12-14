'use strict';

(() => {
  const vscode = acquireVsCodeApi();
  const el = id => document.getElementById(id);
  const form = el('controls');
  const controls = [...form.querySelectorAll('select, input')];
  const normalization = el('normalization');
  const saved = vscode.getState();
  let acquisition, amplitude, samples = 0, range = null, wanted = null, displayed = null, style = null;
  let serial = 0, timer, busy = false, failed = false, validation = '';
  form.inert = true;

  const charts = new RFCharts((start, stop) => {
    range = [start, stop];
    update();
  }, resetRange, text => { el('cursor').textContent = text; });

  function resetRange() {
    if (samples) { range = [0, samples]; update(); }
  }
  el('full').addEventListener('click', resetRange);
  el('retry').addEventListener('click', () => {
    el('retry').hidden = true;
    status('正在读取 I/Q 文件…');
    vscode.postMessage({ type: 'open' });
  });

  function status(text, error = false) {
    el('status').textContent = text;
    el('status').dataset.level = error ? 'error' : '';
    el('messagebar').hidden = !text;
  }

  function invalid(id, message) {
    el(id).setAttribute('aria-invalid', 'true');
    throw new Error(message);
  }

  function readSettings() {
    for (const ctl of controls) ctl.removeAttribute('aria-invalid');
    for (const ctl of controls) {
      if (ctl.tagName === 'INPUT' && !ctl.disabled && !ctl.validity.valid) {
        invalid(ctl.id, '请检查「' + ctl.labels[0].textContent.trim() + '」的数值范围。');
      }
    }
    const num = id => el(id).valueAsNumber;
    const windowType = el('windowType').value;
    if (windowType === 'hann' && num('windowLength') < 3) {
      invalid('windowLength', '对称 Hann 窗至少需要 3 个采样点。');
    }
    if (num('windowLength') > num('nfft')) invalid('windowLength', '窗长须小于或等于 NFFT。');
    if (num('hopLength') > num('windowLength')) invalid('hopLength', '步长须小于或等于窗长。');
    const fixed = !normalization.disabled && normalization.value === 'fixed';
    const params = {
      start: range[0], stop: range[1], envBlock: num('envBlock'),
      envMode: el('envMode').value, nfft: num('nfft'), windowLength: num('windowLength'),
      hopLength: num('hopLength'), windowType, spectrumMode: el('spectrumMode').value,
    };
    // Only the absolute log magnitude depends on the selected I/Q scale.
    if (params.spectrumMode === 'ln') params.normalization = fixed ? 'fixed' : 'raw';
    const style = {
      ...acquisition, channel: el('channel').value,
      divisor: fixed ? 32768 : 1,
      colorRange: el('colorRange').value,
      frequencyView: el('sides').value === 'positive' ? 'positive' : el('order').value,
    };
    return { params, style };
  }

  function remember() {
    const active = controls.filter(ctl => !ctl.disabled);
    vscode.setState({ samples, range, controls: Object.fromEntries(active.map(ctl => [ctl.id, ctl.value])) });
  }

  function ms(n) {
    return Number((n / (acquisition.fs * 1000)).toPrecision(7)).toString();
  }

  function displayView() {
    const { fs, channel, frequencyView, divisor } = style;
    const single = frequencyView === 'positive';
    el('order').hidden = single;
    el('specTitle').textContent = single ? '单边时频图' : '双边时频图';
    el('full').disabled = range[0] === 0 && range[1] === samples;
    if (!displayed) return;
    const { params, wave, env } = displayed;
    const fmt = value => Number(value.toPrecision(5)).toString();
    el('range').textContent = ms(params.start) + ' – ' + ms(params.stop) + ' ms';
    el('legendI').hidden = channel === 'q';
    el('legendQ').hidden = channel === 'i';
    el('waveInfo').textContent = '全段 RMS ' + fmt(amplitude.rms / divisor) +
      ' · 峰值 ' + fmt(amplitude.peak / divisor) + (wave.stride > 1 ? ' · 保留极值' : '');
    el('envLegend').textContent = params.envMode === 'rms' ? 'RMS' : '平均幅值';
    el('envInfo').textContent = params.envBlock + ' 点 / ' + Number((params.envBlock / fs).toPrecision(5)) + ' μs';
    const axis = frequencyView === 'native' ? '频率（模 Fs）' : '基带频偏';
    const windowName = params.windowType === 'hann' ? 'Hann' : 'Hamming';
    const logMagnitude = params.spectrumMode === 'ln';
    const scale = logMagnitude ? 'ln|X|' : '相对功率 (dB)';
    el('specInfo').title = logMagnitude
      ? '对当前幅值尺度下的加窗 FFT 逐点取 ln(max(|X|, 10⁻¹²))，再按显示格取平均。'
      : '10 log₁₀(P / P_ref)，P 为格内平均功率，P_ref 为当前双边谱中最大的频点时间平均功率。';
    el('specInfo').textContent = windowName + ' · ' + scale + ' · ' + axis + ' / MHz · Δf ' +
      Number((fs * 1000 / params.nfft).toPrecision(5)) + ' kHz';
    charts.setView({ ...displayed, wave: scaleTrace(wave, divisor), env: scaleTrace(env, divisor) }, style);
  }

  function update() {
    if (!samples || failed) return;
    let settings;
    try { settings = readSettings(); validation = ''; }
    catch (err) { validation = err.message; status(validation, true); return; }
    const { params } = settings;
    style = settings.style;
    displayView();
    remember();
    const key = JSON.stringify(params);
    if (wanted?.key === key) {
      status(wanted.error || (busy ? '正在计算…' : ''), !!wanted.error);
      return;
    }
    wanted = { id: ++serial, key, params };
    busy = true;
    status('正在计算…');
    vscode.postMessage({ type: 'render', id: serial, ...params });
  }

  form.addEventListener('input', event => {
    clearTimeout(timer);
    if (event.target.tagName === 'SELECT') update();
    else timer = setTimeout(update, 220);
  });
  form.addEventListener('change', () => { clearTimeout(timer); update(); });
  form.addEventListener('submit', event => { event.preventDefault(); clearTimeout(timer); update(); });

  function floats(base64) {
    if (Uint8Array.fromBase64) return new Float32Array(Uint8Array.fromBase64(base64).buffer);
    const decoded = atob(base64), bytes = new Uint8Array(decoded.length);
    for (let i = 0; i < decoded.length; i++) bytes[i] = decoded.charCodeAt(i);
    return new Float32Array(bytes.buffer);
  }

  window.addEventListener('message', ({ data }) => {
    if (data.type === 'fatal') {
      document.body.removeAttribute('data-ready');
      el('filename').textContent = data.name;
      el('metadata').textContent = '';
      failed = true;
      busy = false;
      wanted = null;
      form.inert = true;
      status(data.message, true);
      el('retry').hidden = false;
    } else if (data.type === 'ready') {
      document.body.setAttribute('data-ready', '');
      samples = data.samples;
      displayed = null;
      const fs = data.sampleRateHz / 1e6;
      const fc = data.centerFrequencyHz == null ? null : data.centerFrequencyHz / 1e6;
      acquisition = { fs, fc }; // MS/s and MHz
      const m100 = data.format === 'cf16_le';
      amplitude = data.amplitude;
      el('normalizationField').hidden = normalization.disabled = !m100;
      const previous = saved?.samples === samples && saved.controls?.normalization;
      normalization.value = m100 && previous !== 'raw' ? 'fixed' : 'raw';
      el('filename').textContent = data.name;
      el('metadata').textContent = (m100 ? 'UAV-M100-Hovering · cf16_le · ' : '') +
        samples.toLocaleString() + ' 对 I/Q 采样 · ' + ms(samples) + ' ms · 采样率 ' +
        fs + ' MS/s' + (data.defaultSampleRate ? '（默认）' : '') +
        (fc === null ? ' · 中心频率未知' : ' · 中心频率 ' + fc + ' MHz');
      // Match the 25.6 μs analysis window at 10 MS/s and 80 MS/s.
      const nfft = m100 ? 256 : 2048;
      el('envBlock').max = samples;
      el('windowLength').max = Math.min(samples, 65536);
      el('envBlock').value = Math.min(nfft / 4, samples);
      el('nfft').value = nfft;
      el('windowLength').value = Math.min(nfft, samples);
      el('hopLength').value = Math.max(1, Math.floor(Number(el('windowLength').value) / 2));
      range = [0, samples];
      if (saved?.samples === samples) {
        for (const ctl of controls) {
          if (ctl !== normalization && saved.controls?.[ctl.id] !== undefined) ctl.value = saved.controls[ctl.id];
        }
        const r = saved.range;
        if (Array.isArray(r) && r.length === 2 && r.every(Number.isSafeInteger) && r[0] >= 0 && r[0] < r[1] && r[1] <= samples) range = r;
      }
      failed = false;
      form.inert = false;
      el('retry').hidden = true;
      update();
    } else if (data.id === wanted?.id) {
      busy = false;
      if (data.type === 'error') {
        wanted.error = data.message;
        status(validation || data.message, true);
      } else if (data.type === 'result') {
        const { stft } = data;
        if (stft) stft[stft.mode] = floats(stft[stft.mode]);
        displayed = { ...data, params: wanted.params };
        displayView();
        status(validation, !!validation);
      }
    }
  });

  vscode.postMessage({ type: 'open' });
})();
