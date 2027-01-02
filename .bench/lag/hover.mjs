// Which rules make the browser restyle everything below whatever the pointer is over?
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
const walk = (d) => readdirSync(d).flatMap((n) => { const p = join(d, n); return statSync(p).isDirectory() ? walk(p) : [p]; });
for (const file of walk('src').filter((f) => /\.(css|svelte)$/.test(f))) {
  let text = readFileSync(file, 'utf8'); if (file.endsWith('.svelte')) text = [...text.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map((m) => m[1]).join('\n');
  text = text.replace(/\/\*[\s\S]*?\*\//g, '');
  for (const [, list] of text.matchAll(/([^{}]+)\{/g)) {
    if (!/:hover|:active|:focus/.test(list) || /^\s*@/.test(list)) continue;
    const parts = []; let depth = 0, one = ''; for (const c of list) { if (c === '(') depth++; if (c === ')') depth--; if (c === ',' && !depth) { parts.push(one); one = ''; } else one += c; } parts.push(one);
    for (const raw of parts) {
      const sel = raw.trim().replace(/:global\(((?:[^()]|\([^()]*\))*)\)/g, '$1');
      let d = 0, cut = -1; for (let i = 0; i < sel.length; i++) { if (sel[i] === '(') d++; if (sel[i] === ')') d--; if (!d && /[\s>+~]/.test(sel[i])) cut = i; }
      if (cut < 0) continue; const left = sel.slice(0, cut), right = sel.slice(cut + 1);
      if (!/:hover|:active|:focus/.test(left)) continue;
      const plain = right.replace(/:(?:where|is|not)\((?:[^()]|\([^()]*\))*\)/g, '').replace(/::?[a-z-]+(\([^)]*\))?/g, '');
      if (!plain.trim() || plain.trim() === '*' || process.argv[2]) console.log(file, '|', sel.replace(/\s+/g, ' '));
    }
  }
}
