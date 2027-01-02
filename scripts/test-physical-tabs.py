"""Interactive local check for the actual mouse, no simulated input or hooks."""
import argparse
import hashlib
import http.server
import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import threading
import time

HTML = """<!doctype html><meta charset="utf-8"><title>M4</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#13191e;color:#eff4fa;font:18px/1.44 'Segoe UI',sans-serif;height:300vh}
main{position:fixed;inset:0;overflow:auto;padding:4vh 6vw;pointer-events:none}
small{color:#9ec8e1;font-size:14px;letter-spacing:.1em}h1{margin:.2em 0 .6em;font-size:30px}
p{margin:12px 0}b{color:#9fd7ff}span{color:#f8c16c} .ok{color:#6ce2bc}
#out{margin-top:24px;padding:16px;border-left:4px solid #57a8df;background:#222c35;font-weight:500}
</style><main><small>CHROMINIMUM　 /　 D112　 /　 ЛОКАЛЬНЫЙ ТЕСТ</small>
<h1>Мышь и вкладки</h1>
<p>1. Наведите курсор на эту страницу. Прокрутите вниз на один щелчок.</p>
<p>2. С зажатым <b>Ctrl</b> прокрутите вверх на один щелчок, подождите секунду и прокрутите вниз. Отпустите Ctrl.</p>
<p>3. Зажмите вкладку <b>M4</b> за текст. Держите над <b>левой стрелкой</b> полосы вкладок до позиции 1. Не отпуская, ведите к <b>правой стрелке</b> перед плюсом и держите до позиции 4. Отпустите.</p>
<div id="out">Колесо　<span id="s">жду</span>　　 Масштаб　<span id="z">100%</span><br>
Позиция M4　<span id="m">4</span><br><span id="done">После проверки закройте это окно крестиком.</span></div>
</main><script>
let d=devicePixelRatio, hist=[100], moved=false, scrolled=false;
const $=id=>document.getElementById(id);
function send(k,v){fetch('./'+k+'/'+v,{method:'POST'}).catch(()=>{})}
function drew(){
 if(moved && scrolled && hist.length>2 && hist.at(-1)===100){
 $('done').textContent='Все действия записаны. Закройте это окно крестиком.';$('done').className='ok'}
}
addEventListener('scroll',()=>{if(!scrolled && scrollY>0){scrolled=true;send('scroll',Math.round(scrollY));$('s').textContent='есть';$('s').className='ok';drew()}})
addEventListener('wheel',e=>send(e.ctrlKey?'ctrlwheel':'wheel', Math.round(e.deltaY)),{passive:true})
addEventListener('resize',()=>{let p=Math.round(devicePixelRatio/d*100);if(p!==hist.at(-1)){send('zoom',p);hist.push(p);$('z').textContent=hist.slice(-6).join(' → ')+' %';if(hist.length>2&&p===100)$('z').className='ok';drew()}})
setInterval(async()=>{try{let a=await (await fetch('./order')).json(); $('m').textContent=a.slice(-10).join(' → ');
 if(a.includes(1)&&a.at(-1)===4){moved=true;$('m').className='ok';drew()}}catch{}},250)
send('baseline',Math.round(100*d))
</script>"""


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("directory", type=Path)
    cli.add_argument("output", type=Path)
    cli.add_argument("--shell-sha256", help="Expected hash of a locally built replacement shell")
    args = cli.parse_args()
    core = args.directory.resolve(strict=True)
    files = json.loads((Path(__file__).resolve().parents[1] / "docs/research/d112-files.json").read_bytes())
    for f in ("chrominimum.dll", "chrominimum.exe", "libcef.dll"):
        with (core / f).open("rb") as stream:
            expected = files["core/seed/" + f]
            if f == "chrominimum.dll" and args.shell_sha256:
                expected = args.shell_sha256.lower()
            if hashlib.file_digest(stream, "sha256").hexdigest() != expected:
                raise ValueError(f)
    out = args.output.resolve()
    out.mkdir()
    data = out / "disposable"
    data.mkdir()
    token = "/" + secrets.token_hex(16) + "/"
    start = time.monotonic()
    events = []
    log = data / "smoke.log"

    def moves():
        text = log.read_text(encoding="utf8", errors="replace") if log.exists() else ""
        return [list(map(int, row)) for row in re.findall(r"tab_moved; id=(-?\d+); from=(\d+); to=(\d+)", text)]

    class Local(http.server.BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            if self.path == token + "order":
                body = json.dumps([4] + [b - 39 for _, _, b in moves()]).encode()
            elif re.fullmatch(token + r"[PM]\d+", self.path):
                label = "D112 + ТЕСТОВАЯ СБОРКА" if args.shell_sha256 else "D112"
                body = HTML.replace("D112", label).replace("<title>M4", "<title>" + self.path.split("/")[-1]).encode()
            else:
                return self.send_error(404)
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_POST(self):
            hit = re.fullmatch(token + r"(wheel|ctrlwheel|zoom|scroll|baseline)/(-?\d{1,6})", self.path)
            if not hit:
                return self.send_error(404)
            events.append([round(time.monotonic() - start, 3), hit[1], int(hit[2])])
            (out / "events.json").write_text(json.dumps(events))
            self.send_response(204)
            self.end_headers()

    with http.server.HTTPServer(("127.0.0.1", 0), Local) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        base = f"http://127.0.0.1:{server.server_port}" + token
        names = [f"P{i+1}" for i in range(40)] + [f"M{i+1}" for i in range(4)]
        records = [("pin=" if n.startswith("P") else "tab=") + base + n + "\t" + n for n in names]
        session = data / "last-session"
        session.write_text("version=1\nactive=43\n" + "\n".join(records) + "\n")
        (data / "shell-settings").write_text("version=1\nstartup_mode=last\n")
        (data / "window-size").write_text("1100 740 normal\n")
        env = {k: v for k, v in os.environ.items() if not k.startswith("CHROMINIMUM_")}
        env["CHROMINIMUM_DATA_DIR"] = str(data)
        proc = subprocess.Popen([core / "chrominimum.exe", "--smoke-test", "--test-tabs", "--test-menu"],
                                env=env, cwd=core, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        (out / "pid").write_text(str(proc.pid))
        code = proc.wait()
        server.shutdown()
    path = moves()
    saved = [line for line in session.read_text(encoding="utf8").splitlines() if line.startswith(("tab=", "pin="))]
    zoom = [100] + [v for _, k, v in events if k == "zoom"]
    checks = {
        "scroll": any(k == "scroll" and n > 0 for _, k, n in events),
        "zoom": len(zoom) >= 3 and max(zoom) > 100 and zoom[-1] == 100,
        "drag": (len({i for i, _, _ in path}) == 1 and
                 [(a,b) for _,a,b in path] == [(43,42),(42,41),(41,40),(40,41),(41,42),(42,43)]),
        "saved_order": [r.split("\t")[0] for r in saved] == [r.split("\t")[0] for r in records],
        "closed": code == 0,
    }
    result = dict(events=events, moves=path, checks=checks, code=code, saved=len(saved),
                  shell=args.shell_sha256 or files["core/seed/chrominimum.dll"])
    (out / "result.json").write_text(json.dumps(result, indent=2) + "\n")
    print(result)
    return int(not all(checks.values()))


if __name__ == "__main__":
    raise SystemExit(main())
