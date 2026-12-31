"""Read back original KB receipts using the installed current MemPalace backend."""
import sys,os,json,pathlib,sqlite3,hashlib,runpy
output=os.fdopen(os.dup(1),'w')
bridge=runpy.run_path(str(pathlib.Path(__file__).with_name('mp_bridge.py')))
collection=bridge['_get_collection']()
base=pathlib.Path.home()/'.heinu1-bot';out=base/'maintenance/20261121-failed'
c=sqlite3.connect(f'file:{base}/sessions.db?mode=ro',uri=True);c.row_factory=sqlite3.Row
report={'jobs':{}}
jobs=c.execute("select id,context_json,prompt from workflow_jobs where status in ('failed','blocked')").fetchall()
if not jobs:
    print('No failed jobs; existing KB evidence is unchanged.',file=output);output.flush();os._exit(0)
for row in jobs:
    drawer='drawer_heinu1_job_'+hashlib.sha256(row['id'].encode()).hexdigest()[:24]
    receipt=collection.get(ids=[drawer],include=['documents','metadatas'])
    expected=json.loads(row['context_json']).get('rawText') or row['prompt']
    verified=bool(receipt['ids']) and expected.strip() in receipt['documents'][0]
    report['jobs'][row['id']]={'verified':verified,'drawerId':drawer,'inputSha256':hashlib.sha256(expected.encode()).hexdigest()}
out.mkdir(parents=True,exist_ok=True);p=out/'kb-verification.json';p.write_text(json.dumps(report,indent=2));p.chmod(0o600)
print(json.dumps({'jobs':len(report['jobs']),'verified':sum(x['verified']for x in report['jobs'].values())}),file=output)
output.flush();sys.stderr.flush();os._exit(0)
