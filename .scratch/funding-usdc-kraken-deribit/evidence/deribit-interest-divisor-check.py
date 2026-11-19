import json,sys
d=json.load(open(sys.argv[1])); worst=0
for c,v in d['coins'].items():
  h=v['history']['result']
  for i in range(7,len(h)):
    w=h[i-7:i+1]
    pred=sum(r['interest_1h']*r['prev_index_price'] for r in w)/w[0]['prev_index_price']
    act=h[i]['interest_8h']
    if act or pred:
      rel=abs(pred-act)/max(abs(act),1e-30); worst=max(worst,rel)
  print(c,'last pred %.12e act %.12e'%(pred,act))
print('worst rel err',worst)
