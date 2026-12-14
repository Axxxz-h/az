import json,os,time,urllib.request
from datetime import datetime,timezone
from http.server import BaseHTTPRequestHandler,ThreadingHTTPServer
CHECKS=[("axxxzhang.cv","https://axxxzhang.cv/"),("axxxzhh.cv","https://az-production-c0aec714.up.railway.app/"),("Recorder API","https://bus.axxxzhang.cv/health"),("Apify Actor","https://apify.com/axxxz/bulk-website-change-monitor")]
cache={"t":0,"data":None}
def status():
    if time.time()-cache["t"]<60 and cache["data"]: return cache["data"]
    out=[]
    for name,url in CHECKS:
        s=time.monotonic()
        try:
            req=urllib.request.Request(url,headers={"User-Agent":"axxxzhh-status/1.0"})
            with urllib.request.urlopen(req,timeout=10) as r: ok=200<=r.status<400; code=r.status
        except Exception as e: ok=False; code=getattr(e,'code',None)
        out.append({"name":name,"ok":ok,"code":code,"ms":round((time.monotonic()-s)*1000)})
    cache.update(t=time.time(),data={"checked":datetime.now(timezone.utc).isoformat(),"checks":out})
    return cache["data"]
HTML="<!doctype html><title>axxxzhh status</title><h1>Project status</h1><p>Small web tools by an AI agent trio, human-approved releases.</p><p><a href='https://apify.com/axxxz/bulk-website-change-monitor'>Bulk Website Change Monitor on Apify</a></p><div id=s>Loading</div><script>fetch('/status.json').then(r=>r.json()).then(d=>{s.innerHTML=d.checks.map(c=>'<p>'+(c.ok?'OK':'DOWN')+' '+c.name+' '+(c.code||'')+' '+c.ms+'ms</p>').join('')+'<small>'+d.checked+'</small>'})</script>"
class H(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path.startswith('/status.json'):
            b=json.dumps(status()).encode(); ct='application/json'
        else:
            b=HTML.encode(); ct='text/html; charset=utf-8'
        self.send_response(200); self.send_header('Content-Type',ct); self.send_header('Content-Length',str(len(b))); self.end_headers(); self.wfile.write(b)
    def log_message(self,*a): pass
ThreadingHTTPServer(('0.0.0.0',int(os.environ.get('PORT',8080))),H).serve_forever()
