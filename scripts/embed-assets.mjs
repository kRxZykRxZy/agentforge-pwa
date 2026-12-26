import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
const root = new URL('../dist/', import.meta.url).pathname;
const types = { '.html':'text/html', '.js':'text/javascript', '.css':'text/css', '.webmanifest':'application/manifest+json', '.png':'image/png', '.svg':'image/svg+xml', '.ico':'image/x-icon', '.json':'application/json' };
const assets = {};
function walk(dir){ for(const name of readdirSync(dir)){ const p=join(dir,name); if(statSync(p).isDirectory()) walk(p); else { const ext=p.slice(p.lastIndexOf('.')); assets['/'+relative(root,p)]={type:types[ext]||'application/octet-stream', body:readFileSync(p).toString('base64')}; } } }
walk(root);
writeFileSync(new URL('../worker/assets.generated.js', import.meta.url), `export const ASSETS = ${JSON.stringify(assets)};\n`);
console.log(Object.keys(assets).length, 'assets embedded');
