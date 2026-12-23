# usage: mutrun.py <tsv…>: runs the two unit test files against each mutation of swarm-ways.ts, four at a time, in copies of the server's tests
import sys, os, subprocess, shutil, concurrent.futures as cf
R=os.path.realpath(os.path.join(os.path.dirname(__file__),'../..')); S=os.environ.get('SCRATCH') or sys.exit('set SCRATCH to an empty directory outside the repository')
F='apps/server/src/realtime/swarm-ways.ts'
src=open(f'{R}/{F}',encoding='utf-8').read()
def esc(x): return x.encode().decode('unicode_escape').encode('latin1').decode('utf-8')
jobs=[]
for t in sys.argv[1:]:
    for l in open(t,encoding='utf-8'):
        l=l.rstrip('\n')
        if not l: continue
        name,o,n=(l.split('\t')+[''])[:3]; o,n=esc(o),esc(n)
        if src.count(o)!=1: print('SKIP',name,'anchors',src.count(o)); continue
        jobs.append((name,src.replace(o,n)))
W=[f'{S}/mutw/{i}' for i in range(4)]
for w in W:
    shutil.rmtree(w,ignore_errors=True); os.makedirs(f'{w}/apps/server/test')
    for d in ('package.json','vitest.config.ts','tsconfig.base.json','tsconfig.json'):
        if os.path.exists(f'{R}/{d}'): shutil.copy(f'{R}/{d}',w)
    os.symlink(f'{R}/node_modules',f'{w}/node_modules'); shutil.copytree(f'{R}/packages',f'{w}/packages',symlinks=True)
    shutil.copytree(f'{R}/apps/server/src',f'{w}/apps/server/src')
    for f in ('package.json','tsconfig.json'): shutil.copy(f'{R}/apps/server/{f}',f'{w}/apps/server/')
    for f in ('swarm-ways.test.ts','swarm-ways-flight.test.ts'): shutil.copy(f'{R}/apps/server/test/{f}',f'{w}/apps/server/test/')
import queue
q=queue.Queue(); [q.put(w) for w in W]
def run(j):
    w=q.get()
    try:
        open(f'{w}/{F}','w',encoding='utf-8').write(j[1])
        r=subprocess.run(['timeout','150','npx','vitest','run','apps/server/test/swarm-ways.test.ts','apps/server/test/swarm-ways-flight.test.ts'],cwd=w,capture_output=True,text=True)
        o=r.stdout+r.stderr; fails=[x.strip() for x in o.split('\n') if '×' in x]
        return f"{'caught  ' if r.returncode else 'SURVIVED'} {j[0]} | {len(fails)} | {fails[0][:110] if fails else (o[-200:] if r.returncode else '')}"
    finally: q.put(w)
with cf.ThreadPoolExecutor(4) as ex:
    for r in ex.map(run,[('none',src)]+jobs): print(r,flush=True)
