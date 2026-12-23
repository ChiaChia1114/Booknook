# usage: mutfind3.py <tsv> [N]: for each mutation, the scenes in which it answers otherwise
import sys, os, subprocess, concurrent.futures as cf
R=os.path.realpath(os.path.join(os.path.dirname(__file__),'../..')); S=os.environ.get('SCRATCH') or sys.exit('set SCRATCH to an empty directory outside the repository')
os.makedirs(f'{S}/v',exist_ok=True)
if not os.path.lexists(f'{S}/node_modules'): os.symlink(f'{R}/node_modules',f'{S}/node_modules')
src=open(f'{R}/apps/server/src/realtime/swarm-ways.ts',encoding='utf-8').read()
N=sys.argv[2] if len(sys.argv)>2 else '4000'
def esc(x): return x.encode().decode('unicode_escape').encode('latin1').decode('utf-8')
open(f'{S}/v/orig.ts','w',encoding='utf-8').write(src)
jobs=[]
for l in open(sys.argv[1],encoding='utf-8'):
    l=l.rstrip('\n')
    if not l: continue
    name,o,n=(l.split('\t')+[''])[:3]; o,n=esc(o),esc(n)
    if src.count(o)!=1: print('SKIP',name,'anchors',src.count(o)); continue
    p=f'{S}/v/m_{name}.ts'; open(p,'w',encoding='utf-8').write(src.replace(o,n)); jobs.append((name,p))
def run(j):
    e=dict(os.environ,ORIG=f'{S}/v/orig.ts',MUT=j[1],NAME=j[0]); return subprocess.run(['npx','tsx',f'{R}/handoff/tools/mutfind3.mts','1',N],cwd=R,env=e,capture_output=True,text=True)
with cf.ThreadPoolExecutor(4) as ex:
    for r in ex.map(run,jobs): print(r.stdout.rstrip() or r.stderr[-600:])
