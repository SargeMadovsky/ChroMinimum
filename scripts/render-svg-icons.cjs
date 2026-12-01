// Developer command: rasterizes SVG icons (the source of truth) to PNG at 1x
// and 2x with the browser's own engine, through a disposable profile. No new
// dependency; the browser embeds the PNGs.
// Usage: <exe> [--alpha] <size-dip> <name.svg>... (files in assets/icons;
// writes name.png and name@2x.png next to them, or with --alpha the coverage
// masks name.alpha and name@2x.alpha: one byte per pixel, row by row, which
// the shell tints with theme colours)
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const {spawn} = require('node:child_process');
const assert = require('node:assert/strict');
const delay = ms => new Promise(r => setTimeout(r, ms));

async function main() {
  const args = process.argv.slice(2);
  const alpha = args[1] === '--alpha' && args.splice(1, 1).length > 0;
  const [exe, sizeArg, ...names] = args;
  const size = Number(sizeArg);
  assert(exe && size > 0 && names.length, 'Usage: <exe> <size-dip> <name.svg>...');
  const dir = path.resolve(__dirname, '../assets/icons');
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'ChroMinimum-icons-'));
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('CHROMINIMUM_')));
  env.CHROMINIMUM_DATA_DIR = data;
  const child = spawn(path.resolve(exe), ['--smoke-test', '--test-cdp', '--url=about:blank'], {env, stdio: 'ignore'});
  try {
    const portFile = path.join(data, 'profile-smoke', 'DevToolsActivePort');
    for (let i = 0; !fs.existsSync(portFile); i++) { assert(i < 600, 'no DevTools port'); await delay(100); }
    await delay(500);
    const port = Number(fs.readFileSync(portFile, 'utf8').split('\n')[0]);
    const page = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find(p => p.type === 'page');
    const socket = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise(r => { socket.onopen = r; });
    let serial = 0; const pending = new Map();
    socket.onmessage = e => { const m = JSON.parse(e.data); pending.get(m.id)?.(m); pending.delete(m.id); };
    const call = (method, params = {}) => new Promise((resolve, reject) => {
      const id = ++serial; pending.set(id, m => m.error ? reject(Error(JSON.stringify(m.error))) : resolve(m.result));
      socket.send(JSON.stringify({id, method, params}));
    });
    await call('Emulation.setDefaultBackgroundColorOverride', {color: {r: 0, g: 0, b: 0, a: 0}});
    for (const name of names) {
      const svg = fs.readFileSync(path.join(dir, name));
      for (const scale of [1, 2]) {
        const px = size * scale;
        const html = `<!doctype html><style>html,body{margin:0;background:transparent}img{display:block}</style><img width="${px}" height="${px}" src="data:image/svg+xml;base64,${svg.toString('base64')}">`;
        await call('Page.navigate', {url: `data:text/html;base64,${Buffer.from(html).toString('base64')}`});
        await delay(300);
        if (alpha) {
          const r = await call('Runtime.evaluate', {returnByValue: true, awaitPromise: true, expression: `(async()=>{const i=document.images[0];await i.decode();
            const c=new OffscreenCanvas(${px},${px}),g=c.getContext('2d');g.drawImage(i,0,0,${px},${px});
            return Array.from(g.getImageData(0,0,${px},${px}).data.filter((_,k)=>k%4===3))})()`});
          assert.equal(r.result.value.length, px * px);
          const out = path.join(dir, name.replace(/\.svg$/, scale === 1 ? '.alpha' : '@2x.alpha'));
          fs.writeFileSync(out, Buffer.from(r.result.value));
          console.log(path.basename(out));
          continue;
        }
        const shot = await call('Page.captureScreenshot', {format: 'png', clip: {x: 0, y: 0, width: px, height: px, scale: 1}});
        const out = path.join(dir, name.replace(/\.svg$/, scale === 1 ? '.png' : '@2x.png'));
        fs.writeFileSync(out, Buffer.from(shot.data, 'base64'));
        console.log(path.basename(out));
      }
    }
    socket.close();
  } finally {
    child.kill();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
