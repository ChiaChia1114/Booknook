import sys
def rep(p, old, new, count=1):
    s=open(p,encoding='utf-8').read(); n=s.count(old)
    if n!=count: sys.exit(f'{p}: found {n} (wanted {count}) for: {old[:90]!r}')
    open(p,'w',encoding='utf-8').write(s.replace(old,new))
