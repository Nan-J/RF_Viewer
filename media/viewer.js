'use strict';

(() => {
  const vscode = acquireVsCodeApi();
  const el = id => document.getElementById(id);
  const form = el('controls');
  const controls = [...form.querySelectorAll('select, input')];
  const acquisition = { fs: 80, fc: 2440 }; // DroneRFb-DIR: MS/s and MHz.
  const saved = vscode.getState();
  let samples = 0, range = null, wanted = null, displayed = null, style = null;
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
    status('正在读取 MAT 文件…');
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
    if (num('windowLength') > num('nfft')) invalid('windowLength', '窗长须小于或等于 NFFT。');
    if (num('hopLength') > num('windowLength')) invalid('hopLength', '步长须小于或等于窗长。');
    const params = {
      start: range[0], stop: range[1], envBlock: num('envBlock'),
      envMode: el('envMode').value, nfft: num('nfft'), windowLength: num('windowLength'),
      hopLength: num('hopLength'),
    };
    const style = {
      ...acquisition, channel: el('channel').value, palette: el('palette').value,
      frequencyView: el('sides').value === 'positive' ? 'positive' : el('order').value,
    };
    return { params, style };
  }

  function remember() {
    vscode.setState({ samples, range, controls: Object.fromEntries(controls.map(ctl => [ctl.id, ctl.value])) });
  }

  function displayView() {
    const { fs, fc, channel, frequencyView } = style;
    const single = frequencyView === 'positive';
    el('order').hidden = single;
    el('specTitle').textContent = single ? '单边时频图' : '双边时频图';
    const ms = n => Number((n / (fs * 1000)).toPrecision(7)).toString();
    el('metadata').textContent = samples.toLocaleString() + ' 对 I/Q 采样 · ' + ms(samples) + ' ms · 采样率 ' +
      fs + ' MS/s · 中心频率 ' + fc + ' MHz';
    el('full').disabled = range[0] === 0 && range[1] === samples;
    if (!displayed) return;
    const { params, wave } = displayed;
    el('range').textContent = ms(params.start) + ' – ' + ms(params.stop) + ' ms';
    el('legendI').hidden = channel === 'q';
    el('legendQ').hidden = channel === 'i';
    el('waveInfo').textContent = wave.stride > 1 ? '原始采样 · 显示区间内保留极值' : '原始采样';
    el('envLegend').textContent = params.envMode === 'rms' ? 'RMS' : '平均幅值';
    el('envInfo').textContent = params.envBlock + ' 点 / ' + Number((params.envBlock / fs).toPrecision(5)) + ' μs';
    const axis = frequencyView === 'native' ? '频率（模 Fs）' : '基带频偏';
    el('specInfo').textContent = axis + ' / MHz · Δf ' +
      Number((fs * 1000 / params.nfft).toPrecision(5)) + ' kHz';
    charts.setView(displayed, style);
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
      failed = true;
      busy = false;
      wanted = null;
      form.inert = true;
      status(data.message, true);
      el('retry').hidden = false;
    } else if (data.type === 'ready') {
      samples = data.samples;
      el('filename').textContent = data.name;
      el('envBlock').max = samples;
      el('windowLength').max = Math.min(samples, 65536);
      el('envBlock').value = Math.min(512, samples);
      el('windowLength').value = Math.min(2048, samples);
      el('hopLength').value = Math.max(1, Math.floor(Number(el('windowLength').value) / 2));
      range = [0, samples];
      if (saved?.samples === samples) {
        for (const ctl of controls) if (saved.controls?.[ctl.id] !== undefined) ctl.value = saved.controls[ctl.id];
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
        if (data.stft) data.stft.db = floats(data.stft.db);
        displayed = { ...data, params: wanted.params };
        displayView();
        status(validation, !!validation);
      }
    }
  });

  vscode.postMessage({ type: 'open' });
})();
