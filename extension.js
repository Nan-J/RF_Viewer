'use strict';

const vscode = require('vscode');
const { spawn, execFile } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const readline = require('node:readline');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);
const viewType = 'rfViewer.iq';

async function findPython(uri, context) {
  const configured = vscode.workspace.getConfiguration('rfViewer', uri).get('pythonPath', '').trim();
  const pythonIn = dir => path.join(dir, ...(process.platform === 'win32' ? ['Scripts', 'python.exe'] : ['bin', 'python']));
  const candidates = new Set();
  if (configured) {
    candidates.add(configured.replace(/^~[/\\]/, os.homedir() + path.sep));
  } else {
    // Prefer this document's workspace when several workspace folders are open.
    const roots = [vscode.workspace.getWorkspaceFolder(uri), ...(vscode.workspace.workspaceFolders || [])]
      .filter(Boolean).map(folder => folder.uri.fsPath);
    if (context.extensionMode === vscode.ExtensionMode.Development) roots.push(context.extensionPath);
    for (const root of roots) {
      candidates.add(pythonIn(path.join(root, '.venv')));
      candidates.add(pythonIn(path.resolve(root, '..', '.venv')));
    }
    for (const env of [process.env.VIRTUAL_ENV, process.env.CONDA_PREFIX].filter(Boolean)) {
      candidates.add(process.platform === 'win32' && env === process.env.CONDA_PREFIX
        ? path.join(env, 'python.exe') : pythonIn(env));
    }
    candidates.add('python3');
    candidates.add('python');
  }
  for (const candidate of candidates) {
    try {
      await execFileAsync(candidate, ['-I', '-B', '-c', 'import numpy, scipy.fft, scipy.io, h5py'],
        { windowsHide: true, timeout: 15000 });
      return candidate;
    } catch { /* Try the next available environment. */ }
  }
  throw new Error('找不到可用的 Python 环境。请在含 numpy、scipy、h5py 的环境中找到 Python 路径，设置 rfViewer.pythonPath 后重试。');
}

async function openPanel(document, panel, context) {
  const web = panel.webview;
  const media = vscode.Uri.joinPath(context.extensionUri, 'media');
  web.options = { enableScripts: true, localResourceRoots: [media] };
  let child, lines, metadata, opening = false, disposed = false;
  let busy = false, queued = null;
  const post = msg => { if (!disposed) void web.postMessage(msg); };
  const name = path.basename(document.uri.fsPath);
  const fatal = message => post({ type: 'fatal', name, message });

  function dispatch() {
    if (!child || !metadata || busy || !queued) return;
    const next = queued;
    queued = null;
    busy = true;
    child.stdin.write(JSON.stringify(next) + '\n');
  }

  async function start() {
    if (metadata) { post(metadata); return; }
    if (opening || child || disposed) return;
    opening = true;
    try {
      // Give immediate feedback before probing Python. The worker validates again on read.
      if (path.extname(name).toLowerCase() === '.bin') {
        const sidecar = document.uri.fsPath.slice(0, -4) + '.json';
        const found = await fs.stat(sidecar).then(info => info.isFile(), err => {
          if (err.code === 'ENOENT') return false;
          throw err;
        });
        if (!found) throw new Error(`同一目录中缺少 ${path.basename(sidecar)}，无法打开 ${name}。`);
      }
      const python = await findPython(document.uri, context);
      if (disposed) return;
      child = spawn(python, ['-I', '-B', '-u', path.join(context.extensionPath, 'backend', 'worker.py'), document.uri.fsPath],
        { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      let reported = false, stderr = '';
      const report = message => {
        if (!reported && !disposed) fatal(message);
        reported = true;
      };
      child.stderr.on('data', data => { stderr = (stderr + data.toString()).slice(-1500); });
      child.on('error', err => report(err.message));
      child.stdin.on('error', err => report(err.message));
      lines = readline.createInterface({ input: child.stdout });
      lines.on('line', line => {
        if (disposed) return;
        let msg;
        try { msg = JSON.parse(line); }
        catch { report('计算进程返回了无效数据。'); child.kill(); return; }
        if (msg.type === 'ready') {
          metadata = { ...msg, name };
          post(metadata);
        } else if (msg.type === 'fatal') {
          report(msg.message);
        } else {
          busy = false;
          if (!queued) post(msg);
          dispatch();
        }
      });
      child.on('close', () => {
        report(stderr.trim() || '计算进程已退出。');
        child = metadata = queued = null;
        busy = false;
        lines?.close();
      });
    } catch (err) {
      fatal(err.message);
    } finally {
      opening = false;
    }
  }

  const messages = web.onDidReceiveMessage(msg => {
    if (msg?.type === 'open') void start();
    if (msg?.type === 'render' && metadata && Number.isSafeInteger(msg.id)) {
      queued = msg;
      dispatch();
    }
  });
  panel.onDidDispose(() => {
    disposed = true;
    messages.dispose();
    lines?.close();
    child?.kill();
  });

  const nonce = randomBytes(16).toString('hex');
  const asset = file => web.asWebviewUri(vscode.Uri.joinPath(media, file)).toString();
  web.html = (await fs.readFile(path.join(context.extensionPath, 'media', 'index.html'), 'utf8'))
    .replaceAll('{{source}}', web.cspSource).replaceAll('{{nonce}}', nonce)
    .replace('{{icon}}', asset('icon.png')).replace('{{css}}', asset('viewer.css'))
    .replace('{{charts}}', asset('charts.js'))
    .replace('{{app}}', asset('viewer.js'));
}

function activate(context) {
  context.subscriptions.push(vscode.window.registerCustomEditorProvider(viewType, {
    openCustomDocument(uri) {
      if (!['file', 'vscode-remote'].includes(uri.scheme)) throw new Error('请打开本地或远程工作区中的 MAT 或 BIN 文件。');
      return { uri, dispose() {} };
    },
    resolveCustomEditor: (doc, panel) => openPanel(doc, panel, context),
  }, { webviewOptions: { retainContextWhenHidden: true }, supportsMultipleEditorsPerDocument: false }));
  context.subscriptions.push(vscode.commands.registerCommand('rfViewer.open', async uri => {
    if (!uri) {
      [uri] = await vscode.window.showOpenDialog({
        canSelectMany: false, filters: { 'I/Q 文件（MAT、UAV-M100 BIN）': ['mat', 'bin'] },
      }) || [];
    }
    if (uri) await vscode.commands.executeCommand('vscode.openWith', uri, viewType);
  }));
}

module.exports = { activate };
