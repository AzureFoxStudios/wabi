const page = (await (await fetch('http://127.0.0.1:9222/json')).json()).find((p) => p.type === 'page' && p.url.startsWith(process.argv[2]));
const ws = new WebSocket(page.webSocketDebuggerUrl); await new Promise((r) => { ws.onopen = r; });
ws.onmessage = (m) => { console.log('   page says:', JSON.parse(m.data).result?.result?.value ?? m.data); process.exit(0); };
ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: process.argv[3], userGesture: true, awaitPromise: true } }));
setTimeout(() => { console.log('   page says nothing'); process.exit(1); }, 20000);
