'use strict';

const vscode = require('vscode');
const { readFileSync } = require('node:fs');
const recorder = require('./recorder');

function resolveView(view, context) {
    const { extensionUri, workspaceState } = context;
    const webview = view.webview;
    webview.options = { enableScripts: true, localResourceRoots: [extensionUri] };
    const asset = name => vscode.Uri.joinPath(extensionUri, name);
    const subscriptions = [];
    let session;
    let target;
    let generation = 0;
    let busy = false;
    let pending = false;
    let live = false;
    let timer;
    let closed = false;
    let definitionVersion = 0;
    const scvdPattern = '**/*.[sS][cC][vV][dD]';

    async function loadDefinitions(choose = false) {
        const version = ++definitionVersion;
        const folder = session?.workspaceFolder || vscode.workspace.workspaceFolders?.[0];
        if (!folder) {
            webview.postMessage({ type: 'scvd', files: [] });
            return;
        }
        const key = 'scvd:' + folder.uri.toString();
        try {
            const paths = await vscode.workspace.findFiles(
                new vscode.RelativePattern(folder, scvdPattern), '**/{build,node_modules,.git}/**'
            );
            const saved = workspaceState.get(key);
            const items = paths.map(uri => {
                const name = vscode.workspace.asRelativePath(uri, false).replaceAll('\\', '/');
                const picked = saved ? saved.includes(name) : !/(^|\/)(demo|examples?|tests?)\//i.test(name);
                return { uri, name, label: name.split('/').pop(), description: name, picked };
            });
            // Project definitions take precedence over CMSIS-View defaults.
            items.sort((a, b) => Number(b.name.includes('CMSIS-View/')) - Number(a.name.includes('CMSIS-View/'))
                || a.name.localeCompare(b.name));
            let selected = items.filter(item => item.picked);
            if (choose) {
                if (!items.length) {
                    vscode.window.showInformationMessage('No .scvd files found in this workspace folder.');
                    return;
                }
                const selection = await vscode.window.showQuickPick(items, {
                    canPickMany: true, title: 'Event Recorder: Select SCVD Files', matchOnDescription: true,
                    placeHolder: 'Choose event definitions. Clear all to show raw events.'
                });
                if (!selection || closed || version !== definitionVersion) return;
                selected = items.filter(item => selection.includes(item));
                await workspaceState.update(key, selected.map(item => item.name));
            }
            const files = await Promise.all(selected.map(async ({ name, uri }) => {
                try {
                    const bytes = await vscode.workspace.fs.readFile(uri);
                    return { name, xml: new TextDecoder().decode(bytes) };
                } catch {
                    return { name, error: 'Unable to read this file.' };
                }
            }));
            if (!closed && version === definitionVersion) webview.postMessage({ type: 'scvd', files });
        } catch (error) {
            if (!closed && version === definitionVersion) vscode.window.showWarningMessage(error.message);
        }
    }

    function disconnect() {
        generation++;
        clearTimeout(timer);
        target?.socket.destroy();
        target = undefined;
    }

    async function refresh() {
        clearTimeout(timer);
        if (closed || !view.visible) return;
        if (!session) {
            webview.postMessage({ message: 'Start a Cortex-Debug session with OpenOCD to view events.' });
            return;
        }
        if (busy) {
            pending = true;
            return;
        }
        busy = true;
        const version = generation;
        try {
            const source = target || await recorder.connect(session);
            if (version !== generation) {
                source.socket.destroy();
                return;
            }
            target = source;
            const data = await recorder.snapshot(source);
            if (version === generation) webview.postMessage({ data, sessionId: session.id });
        } catch (error) {
            if (version === generation) {
                disconnect();
                webview.postMessage({ message: error.message });
            }
        } finally {
            busy = false;
            if (!live) disconnect();
            if (!closed && view.visible && (pending || (live && session))) {
                timer = setTimeout(refresh, pending ? 0 : target ? 500 : 2000);
            }
            pending = false;
        }
    }

    function selectSession(current) {
        disconnect();
        session = current?.type === 'cortex-debug' ? current : undefined;
        loadDefinitions();
        refresh();
    }

    const watcher = vscode.workspace.createFileSystemWatcher(scvdPattern);
    subscriptions.push(
        watcher,
        watcher.onDidChange(() => loadDefinitions()),
        watcher.onDidCreate(() => loadDefinitions()),
        watcher.onDidDelete(() => loadDefinitions()),
        vscode.debug.onDidChangeActiveDebugSession(selectSession),
        vscode.debug.onDidTerminateDebugSession(ended => {
            if (ended.id === session?.id) selectSession(undefined);
        }),
        vscode.debug.onDidReceiveDebugSessionCustomEvent(event => {
            if (event.session.id === session?.id && event.event === 'custom-stop') {
                disconnect();
                refresh();
            }
        }),
        view.onDidChangeVisibility(() => {
            if (view.visible) selectSession(vscode.debug.activeDebugSession);
            else disconnect();
        }),
        webview.onDidReceiveMessage(message => {
            if (message.type === 'ready') selectSession(vscode.debug.activeDebugSession);
            if (message.type === 'scvd') loadDefinitions(true);
            if (message.type === 'refresh') {
                disconnect();
                loadDefinitions();
                refresh();
            }
            if (message.type === 'live') {
                live = message.enabled === true;
                if (live) refresh();
                else if (!busy) disconnect();
            }
        })
    );
    view.onDidDispose(() => {
        closed = true;
        disconnect();
        subscriptions.forEach(item => item.dispose());
    });
    webview.html = readFileSync(asset('view.html').fsPath, 'utf8')
        .replaceAll('@@origin@@', webview.cspSource)
        .replace('@@style@@', webview.asWebviewUri(asset('view.css')).toString())
        .replace('@@scvd@@', webview.asWebviewUri(asset('scvd.js')).toString())
        .replace('@@timers@@', webview.asWebviewUri(asset('timers.js')).toString())
        .replace('@@script@@', webview.asWebviewUri(asset('view.js')).toString());
}

function activate(context) {
    const viewId = 'embeddedTools.eventRecorder.events';
    context.subscriptions.push(
        vscode.window.registerWebviewViewProvider(viewId, {
            resolveWebviewView: view => resolveView(view, context)
        }, { webviewOptions: { retainContextWhenHidden: true } }),
        vscode.commands.registerCommand('embeddedTools.eventRecorder.open', async () => {
            // The panel can be registered before the per-view focus command is available.
            const focus = viewId + '.focus';
            const commands = await vscode.commands.getCommands(true);
            return vscode.commands.executeCommand(commands.includes(focus)
                ? focus : 'workbench.view.extension.embeddedToolsEventRecorder');
        })
    );
}

module.exports = { activate };
