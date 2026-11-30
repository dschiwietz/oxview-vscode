// oxView for VS Code
// Reads oxDNA files through the VS Code file system API (so remote files over
// SSH/WSL/containers work transparently) and hands them to an embedded oxView
// instance via its iframe postMessage API ({message: 'drop', files: [...]}).

const vscode = require('vscode');
const path = require('path');

const VIEW_TYPE = 'oxview';

// Extensions oxView understands as configurations / trajectories.
const CONF_EXTS = ['.dat', '.conf', '.oxdna'];
// Extensions that describe a complete system on their own.
const STANDALONE_EXTS = ['.oxview', '.pdb', '.cif', '.mmcif', '.xyz', '.unf'];
// Files in a typical oxDNA run directory that end in .dat but are not configurations.
const NON_CONF_NAMES = /^(energy|hb_|bonds|output_bonds|log|split_energy|stress|forces?|pressure|distance|op_|last_hist|hist|wfile)/i;

/** @type {Set<OxViewPanel>} */
const panels = new Set();
let log;

function activate(context) {
    log = vscode.window.createOutputChannel('oxView');
    log.appendLine(`oxView extension ${context.extension.packageJSON.version} activated (${vscode.env.remoteName ? 'remote: ' + vscode.env.remoteName : 'local'}, extension host: ${context.extension.extensionKind === vscode.ExtensionKind.UI ? 'UI' : 'workspace'})`);
    context.subscriptions.push(
        log,
        vscode.commands.registerCommand('oxview.open', (uri, uris) => openCommand(context, uri, uris)),
        vscode.commands.registerCommand('oxview.new', () => {
            const panel = new OxViewPanel(context, []);
            panels.add(panel);
            return panel.load();
        }),
        vscode.window.createTreeView('oxview.files', {
            treeDataProvider: filesView,
            dragAndDropController: filesView,
        }),
        vscode.commands.registerCommand('oxview.reload', () => {
            const active = [...panels].find(p => p.panel.active);
            if (active) active.reload();
        })
    );
}

function deactivate() {}

/** The viewer that sidebar drops go to: the active one, else the one used last. */
let currentPanel;

/**
 * Sidebar view listing the files loaded in the current viewer. Files dropped
 * onto it from the Explorer are added to that viewer (or open a new one).
 * Drops onto the oxView webview itself are not possible: VS Code disables
 * pointer events on webviews while a drag from the workbench is in progress.
 */
class FilesView {
    constructor() {
        this.dropMimeTypes = ['text/uri-list'];
        this.dragMimeTypes = [];
        this._onDidChange = new vscode.EventEmitter();
        this.onDidChangeTreeData = this._onDidChange.event;
    }

    refresh() {
        this._onDidChange.fire();
    }

    getTreeItem(item) {
        return item;
    }

    getChildren() {
        const hint = new vscode.TreeItem('Drop files here');
        hint.description = currentPanel ? `adds to ${currentPanel.panel.title}` : 'opens a new viewer';
        hint.tooltip = currentPanel
            ? `Files dropped here are added to "${currentPanel.panel.title}", as if dropped onto oxView itself.`
            : 'Drop a .top + configuration, a single .top/.dat, a folder or an .oxview file to open it in oxView.';
        hint.iconPath = new vscode.ThemeIcon('cloud-download');
        if (!currentPanel) return [hint];
        return [hint, ...currentPanel.files.map(uri => {
            const item = new vscode.TreeItem(uri);
            const dir = path.dirname(vscode.workspace.asRelativePath(uri));
            item.description = dir === '.' ? '' : dir;
            item.command = { command: 'vscode.open', title: 'Open', arguments: [uri] };
            return item;
        })];
    }

    async handleDrop(_target, dataTransfer) {
        const text = await dataTransfer.get('text/uri-list')?.asString();
        const uris = (text || '').split(/\r?\n/).filter(l => l && !l.startsWith('#'));
        log.appendLine(`sidebar drop: ${JSON.stringify(uris)}`);
        if (uris.length === 0) return;
        try {
            if (currentPanel) {
                await currentPanel.addDropped(uris);
            } else {
                await vscode.commands.executeCommand('oxview.open', undefined, uris.map(toUri));
            }
        } catch (err) {
            vscode.window.showErrorMessage(`oxView: ${err.message || err}`);
        }
    }
}
const filesView = new FilesView();

async function openCommand(context, uri, uris) {
    try {
        let selected = Array.isArray(uris) && uris.length > 0 ? uris : uri ? [uri] : [];

        // Invoked from the command palette: use the active editor's file or ask.
        if (selected.length === 0) {
            const active = vscode.window.activeTextEditor?.document.uri;
            if (active && active.scheme !== 'untitled') {
                selected = [active];
            } else {
                const picked = await vscode.window.showOpenDialog({
                    canSelectMany: true,
                    openLabel: 'Open in oxView',
                    filters: { 'oxDNA files': ['top', 'dat', 'conf', 'oxdna', 'oxview', 'pdb', 'cif', 'par', 'json', 'txt'], 'All files': ['*'] }
                });
                if (!picked) return;
                selected = picked;
            }
        }

        const files = await resolveFileSet(selected);
        if (!files || files.length === 0) return;

        const panel = new OxViewPanel(context, files);
        panels.add(panel);
        await panel.load();
    } catch (err) {
        vscode.window.showErrorMessage(`oxView: ${err.message || err}`);
    }
}

/**
 * Turns the user's selection into the list of files to load. If only a
 * topology or only a configuration was selected, look for its partner in the
 * same directory. If a folder was selected, look for both there.
 */
async function resolveFileSet(selected) {
    const fileUris = [];
    for (const u of selected) {
        const stat = await vscode.workspace.fs.stat(u);
        if (stat.type & vscode.FileType.Directory) {
            const fromDir = await pickFromDirectory(u);
            if (!fromDir) return undefined;
            fileUris.push(...fromDir);
        } else {
            fileUris.push(u);
        }
    }

    const exts = fileUris.map(u => path.extname(u.path).toLowerCase());
    const standalone = exts.some(e => STANDALONE_EXTS.includes(e));
    const hasTop = exts.includes('.top');
    const hasConf = exts.some(e => CONF_EXTS.includes(e));

    if (standalone || (hasTop && hasConf) || fileUris.length > 1) {
        return fileUris;
    }

    const dir = vscode.Uri.joinPath(fileUris[0], '..');
    if (hasTop) {
        const conf = await pickConfiguration(dir);
        if (!conf) return undefined;
        return [fileUris[0], conf];
    }
    if (hasConf) {
        const top = await pickTopology(dir);
        if (!top) return undefined;
        return [top, fileUris[0]];
    }
    return fileUris;
}

async function listDir(dir) {
    const entries = await vscode.workspace.fs.readDirectory(dir);
    return entries
        .filter(([, type]) => type & vscode.FileType.File)
        .map(([name]) => name);
}

async function pickFromDirectory(dir) {
    const names = await listDir(dir);
    const oxviewFiles = names.filter(n => n.toLowerCase().endsWith('.oxview'));
    const tops = names.filter(n => n.toLowerCase().endsWith('.top'));

    if (tops.length === 0 && oxviewFiles.length > 0) {
        const name = oxviewFiles.length === 1 ? oxviewFiles[0] :
            await vscode.window.showQuickPick(oxviewFiles, { placeHolder: 'Select an .oxview file' });
        return name ? [vscode.Uri.joinPath(dir, name)] : undefined;
    }

    const top = await pickTopology(dir);
    if (!top) return undefined;
    const conf = await pickConfiguration(dir);
    if (!conf) return undefined;
    return [top, conf];
}

async function pickTopology(dir) {
    const tops = (await listDir(dir)).filter(n => n.toLowerCase().endsWith('.top'));
    if (tops.length === 0) {
        vscode.window.showWarningMessage(`oxView: no .top file found in ${dir.path}`);
        return undefined;
    }
    if (tops.length === 1) return vscode.Uri.joinPath(dir, tops[0]);
    const name = await vscode.window.showQuickPick(tops, { placeHolder: 'Select the topology file' });
    return name ? vscode.Uri.joinPath(dir, name) : undefined;
}

async function pickConfiguration(dir) {
    const names = (await listDir(dir)).filter(n =>
        CONF_EXTS.includes(path.extname(n).toLowerCase()) && !NON_CONF_NAMES.test(n));
    if (names.length === 0) {
        vscode.window.showWarningMessage(`oxView: no configuration/trajectory file found in ${dir.path}`);
        return undefined;
    }

    const rank = n => /^last_conf/i.test(n) ? 0 : /^traj/i.test(n) ? 1 : /^init/i.test(n) ? 2 : 3;
    names.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
    if (names.length === 1) return vscode.Uri.joinPath(dir, names[0]);

    const items = await Promise.all(names.map(async n => {
        const stat = await vscode.workspace.fs.stat(vscode.Uri.joinPath(dir, n));
        return { label: n, description: formatSize(stat.size) };
    }));
    const picked = await vscode.window.showQuickPick(items, { placeHolder: 'Select the configuration or trajectory file' });
    return picked ? vscode.Uri.joinPath(dir, picked.label) : undefined;
}

function formatSize(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
    if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
    return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

class OxViewPanel {
    constructor(context, files) {
        this.files = files;
        this.panel = vscode.window.createWebviewPanel(
            VIEW_TYPE,
            'oxView',
            vscode.ViewColumn.Active,
            { enableScripts: true, retainContextWhenHidden: true }
        );
        this.updateTitle();
        this.panel.iconPath = vscode.Uri.joinPath(context.extensionUri, 'media', 'icon.png');
        this.panel.onDidDispose(() => {
            panels.delete(this);
            if (currentPanel === this) currentPanel = [...panels].pop();
            filesView.refresh();
        }, null, context.subscriptions);
        this.panel.onDidChangeViewState(e => {
            if (e.webviewPanel.active && currentPanel !== this) {
                currentPanel = this;
                filesView.refresh();
            }
        }, null, context.subscriptions);
        currentPanel = this;
        this.panel.webview.onDidReceiveMessage(msg => {
            if (msg.type === 'ready' && this.payload) {
                // The webview script is up; hand over the file contents once.
                this.panel.webview.postMessage({ type: 'load', files: this.payload });
                this.payload = undefined;
            } else if (msg.type === 'received') {
                for (const f of msg.files) {
                    log.appendLine(`webview got ${f.name}: ${f.kind}, ${f.size} bytes, starts with ${JSON.stringify(f.head)}`);
                }
            } else if (msg.type === 'error') {
                log.show(true);
                vscode.window.showErrorMessage(`oxView: ${msg.text}`);
            }
        }, null, context.subscriptions);
    }

    updateTitle() {
        const first = this.files.find(f => f.path.toLowerCase().endsWith('.top')) || this.files[0];
        this.panel.title = first ? `oxView: ${path.basename(first.path)}` : 'oxView';
    }

    /** Reads the files into messages for the webview, or returns undefined if the user cancels. */
    async readPayload(uris) {
        const sizes = await Promise.all(uris.map(async f => (await vscode.workspace.fs.stat(f)).size));
        const total = sizes.reduce((a, b) => a + b, 0);
        const limitMB = vscode.workspace.getConfiguration('oxview').get('warnFileSizeMB', 500);
        if (total > limitMB * 1024 ** 2) {
            const choice = await vscode.window.showWarningMessage(
                `oxView: the selected files are ${formatSize(total)}. They will be transferred and loaded into memory. Continue?`,
                { modal: true }, 'Load');
            if (choice !== 'Load') return undefined;
        }

        return vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification,
            title: 'oxView: reading files',
        }, async progress => {
            const out = [];
            for (const f of uris) {
                progress.report({ message: path.basename(f.path) });
                const bytes = await vscode.workspace.fs.readFile(f);
                // Copy into a standalone ArrayBuffer: readFile may return a view
                // into a larger (pooled) buffer, which does not survive the
                // transfer to the webview intact.
                const data = new Uint8Array(bytes.byteLength);
                data.set(bytes);
                out.push({ name: path.basename(f.path), size: data.byteLength, data: data.buffer });
                log.appendLine(`read ${f.toString()} (${data.byteLength} bytes)`);
            }
            return out;
        });
    }

    async load() {
        let payload = [];
        if (this.files.length > 0) {
            payload = await this.readPayload(this.files);
            if (!payload) {
                this.panel.dispose();
                return;
            }
        }

        // Setting the HTML (again) gives a fresh oxView instance, so reloading
        // does not stack a second copy of the structure onto the scene.
        this.payload = payload.length > 0 ? payload : undefined;
        filesView.refresh();
        this.panel.webview.html = getHtml(vscode.workspace.getConfiguration('oxview').get('url'));
    }

    reload() {
        return this.load().catch(err => vscode.window.showErrorMessage(`oxView: ${err.message || err}`));
    }

    /** Files dropped on the sidebar view are added to the current scene, like a drop onto oxView itself. */
    async addDropped(uriStrings) {
        const dropped = uriStrings.map(toUri).filter(Boolean);
        if (dropped.length === 0) {
            vscode.window.showWarningMessage('oxView: could not determine which files were dropped (see Output > oxView).');
            return;
        }
        // Into an empty viewer, complete a lone .top/.dat with its partner as
        // "Open in oxView" does; otherwise pass the files through unchanged so
        // e.g. a trajectory or overlay applies to the loaded structure.
        let uris;
        if (this.files.length === 0) {
            uris = await resolveFileSet(dropped);
        } else {
            uris = [];
            for (const u of dropped) {
                const stat = await vscode.workspace.fs.stat(u);
                if (stat.type & vscode.FileType.Directory) {
                    const fromDir = await pickFromDirectory(u);
                    if (!fromDir) return;
                    uris.push(...fromDir);
                } else {
                    uris.push(u);
                }
            }
        }
        if (!uris || uris.length === 0) return;

        const payload = await this.readPayload(uris);
        if (!payload) return;
        this.files.push(...uris);
        this.updateTitle();
        filesView.refresh();
        this.panel.webview.postMessage({ type: 'load', files: payload });
    }
}

/** Accepts a URI string, or a bare path which is taken to live on the workspace's file system. */
function toUri(s) {
    s = s.trim();
    if (!s) return undefined;
    if (/^[a-z][\w+.-]*:\/\//i.test(s)) return vscode.Uri.parse(s);
    const base = vscode.workspace.workspaceFolders?.[0]?.uri;
    return base ? base.with({ path: s }) : vscode.Uri.file(s);
}

function getHtml(oxviewUrl) {
    const nonce = [...Array(32)].map(() => Math.floor(Math.random() * 36).toString(36)).join('');
    const origin = new URL(oxviewUrl).origin;
    return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; frame-src ${origin}; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<style>
  html, body { margin: 0; padding: 0; height: 100%; overflow: hidden; background: #fff; }
  iframe { border: 0; width: 100%; height: 100vh; display: block; }
  #status { position: absolute; top: 8px; left: 50%; transform: translateX(-50%);
            font: 13px sans-serif; background: rgba(0,0,0,.7); color: #fff;
            padding: 4px 10px; border-radius: 4px; pointer-events: none; z-index: 2; }
</style>
</head>
<body>
<div id="status">Loading oxView…</div>
<iframe id="oxview" src="${oxviewUrl}" allow="fullscreen; clipboard-read; clipboard-write"></iframe>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const iframe = document.getElementById('oxview');
  const status = document.getElementById('status');
  const ORIGIN = ${JSON.stringify(origin)};
  let viewerReady = false;
  const queue = [];

  // Normalise whatever the webview message channel delivered into bytes.
  function toBytes(d) {
    if (d instanceof Uint8Array) return d;
    if (d instanceof ArrayBuffer) return new Uint8Array(d);
    if (ArrayBuffer.isView(d)) return new Uint8Array(d.buffer, d.byteOffset, d.byteLength);
    if (typeof d === 'string') return new TextEncoder().encode(d);
    if (d && d.type === 'Buffer' && Array.isArray(d.data)) return Uint8Array.from(d.data);
    if (d && typeof d === 'object') return Uint8Array.from(Object.values(d));
    return new Uint8Array(0);
  }

  function toFiles(entries) {
    const files = entries.map(f => new File([toBytes(f.data)], f.name));
    vscode.postMessage({ type: 'received', files: files.map((file, i) => ({
      name: file.name, size: file.size, kind: Object.prototype.toString.call(entries[i].data),
      head: new TextDecoder().decode(toBytes(entries[i].data).subarray(0, 80))
    })) });
    const bad = files.filter((file, i) => file.size !== entries[i].size);
    if (bad.length) {
      vscode.postMessage({ type: 'error', text: 'File transfer corrupted: ' + bad.map(f => f.name).join(', ') + ' (see Output > oxView)' });
    }
    return files;
  }

  function flush() {
    if (!viewerReady) return;
    status.style.display = 'none';
    while (queue.length) {
      iframe.contentWindow.postMessage({ message: 'drop', files: queue.shift() }, ORIGIN);
    }
  }

  window.addEventListener('message', event => {
    // Messages from oxView inside the iframe
    if (event.source === iframe.contentWindow) {
      if (event.data && event.data.message === 'oxview_ready') {
        viewerReady = true;
        flush();
      }
      return;
    }
    // Messages from the extension
    const msg = event.data;
    if (msg && msg.type === 'load') {
      queue.push(toFiles(msg.files));
      status.textContent = 'Loading oxView… (' + msg.files.map(f => f.name).join(', ') + ')';
      flush();
    }
  });

  // Fallback for oxView versions that do not send 'oxview_ready'
  iframe.addEventListener('load', () => setTimeout(() => { viewerReady = true; flush(); }, 1500));
  vscode.postMessage({ type: 'ready' });
  iframe.addEventListener('error', () => vscode.postMessage({ type: 'error', text: 'Could not load ' + iframe.src }));
</script>
</body>
</html>`;
}

module.exports = { activate, deactivate };
