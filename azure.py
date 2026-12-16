"""Build static browser assets and the Node module. No secrets at build time."""
from pathlib import Path
import json
from workers.build import build_assets
from scenery import draw

root = Path(__file__).resolve().parent
source = (root/'workers/worker/main.js').read_text(encoding='utf8')
for key,value in {
    '/*__ASSETS__*/{}':json.dumps(build_assets(),ensure_ascii=True),
    '"__SETUP_HASH__"':"Buffer.from(process.env.OFFICE_SETUP_HASH,'base64url').toString('hex')",
    '"__GATE_HASH__"':'process.env.OFFICE_GATE_HASH',
}.items():
    assert source.count(key)==1
    source=source.replace(key,value)
(root/'office.mjs').write_text(source,encoding='utf8')
for theme in ['2','shared-server','shared-cafeteria','shared-rooftop']:
    (root/'images'/f'{theme}.svg').write_text(draw(theme),encoding='utf8')
