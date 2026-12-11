// update-warframes.js
// Checks WFCD and wiki for new warframes not yet in data-items.js.
// With --apply: inserts stubs into WARFRAMES (obtain method left as TODO),
// syncs VAULTED_WF, adds derivable WARFRAME_ABILITIES entries, and adds each tracked frame's
// Helminth subsume ability to HELMINTH_OF_IDS (+ its icon). Subsume data is wiki-only — WFCD has
// none — so the wiki is fetched on every run unless --wfcd-only.
//
// Usage:
//   node dev/update-warframes.js              # detect new warframes + vaulted/ability/helminth changes
//   node dev/update-warframes.js --wfcd-only  # skip wiki fallback (and the Helminth subsume check)
//   node dev/update-warframes.js --wiki-only  # skip WFCD, use wiki directly
//   node dev/update-warframes.js --all        # always fetch wiki (ensures ability data when WFCD has new frames)
//   node dev/update-warframes.js --apply      # insert stubs + write VAULTED_WF + ability changes
//   node dev/update-warframes.js --images     # download images for detected new warframes
//   node dev/update-warframes.js --revert     # restore most recent backup
//   node dev/update-warframes.js --apply --accept-wiki "Brysko,Kullervo Prime"
//                                             # also insert these wiki-only frames (released in game
//                                             # but not yet in WFCD). Their lines get a WIKI_ONLY_MARK
//                                             # comment; once WFCD lists them, --apply removes it.

'use strict';

const fs       = require('fs');
const path     = require('path');
const https    = require('https');
const luaparse = require('luaparse');
const { downloadAbilityIcons } = require('./update-ability-images');

const WFCD_WARFRAMES = path.join(__dirname, 'node_modules/@wfcd/items/data/json/Warframes.json');
const DATA_ITEMS     = path.join(__dirname, '..', 'data', 'data-items.js');
const DATA_ABILITIES = path.join(__dirname, '..', 'data', 'data-abilities.js');
const BACKUP_DIR     = path.join(__dirname, 'backups', 'warframes');
const KEEP_BACKUPS   = 5;
const WIKI_URL       = 'https://wiki.warframe.com/w/Module:Warframes/data?action=raw';

// Names always excluded regardless of source — founder-exclusive, Orion&Sirius and non-game items.
// O&S has been added manually as it is considered by the game to be a Warframe with an Exalted Warframe.
// 'Sirius & Orion' is the combined key used in data-items.js; all three forms must be excluded.
const ALWAYS_EXCLUDE = new Set(['Excalibur Prime', 'Excalibur Umbra Prime', 'Orion', 'Sirius', 'Sirius & Orion', 'Orion & Sirius', 'Stalker']);

// WFCD puts Necramechs (Bonewidow, Voidrig) and Helminth in the Warframes category.
// Filter by uniqueName prefix to exclude them — our data tracks these in other tabs.
const WFCD_EXCLUDE_UNIQUE_PREFIXES = [
  '/Lotus/Powersuits/EntratiMech/',        // Necramechs → tracked in VEHICLES
  '/Lotus/Powersuits/PowersuitAbilities/', // Helminth → not a playable frame
];
function isWfcdNoise(entry) {
  if (ALWAYS_EXCLUDE.has(entry.name)) return true;
  return WFCD_EXCLUDE_UNIQUE_PREFIXES.some(p => (entry.uniqueName || '').startsWith(p));
}

// Primes whose obtain string indicates permanent accessibility outside the vault.
// These are intentionally kept OUT of VAULTED_WF regardless of their technical vault status.
const OBTAIN_PERMA_ACCESSIBLE_RE = /\(Perma-unvaulted\)|Baro Ki'Teer/i;

// ── Backup / revert ──────────────────────────────────────────────────────────

function ensureBackupDir() {
  if (!fs.existsSync(BACKUP_DIR)) fs.mkdirSync(BACKUP_DIR, { recursive: true });
}

function backupTimestamp() {
  return new Date().toISOString().replace(/:/g, '-').replace(/\..+/, '');
}

function saveBackup() {
  ensureBackupDir();
  const ts    = backupTimestamp();
  const saved = [];

  if (fs.existsSync(DATA_ITEMS)) {
    const dest = path.join(BACKUP_DIR, `data-items-${ts}.js`);
    fs.copyFileSync(DATA_ITEMS, dest);
    saved.push(path.basename(dest));
  }
  if (fs.existsSync(DATA_ABILITIES)) {
    const dest = path.join(BACKUP_DIR, `data-abilities-${ts}.js`);
    fs.copyFileSync(DATA_ABILITIES, dest);
    saved.push(path.basename(dest));
  }
  if (saved.length) console.log(`Backed up: ${saved.join(', ')}`);

  const pivot = fs.readdirSync(BACKUP_DIR).filter(f => f.startsWith('data-items-')).sort();
  if (pivot.length > KEEP_BACKUPS) {
    const toDelete = pivot.slice(0, pivot.length - KEEP_BACKUPS);
    for (const f of toDelete) {
      fs.rmSync(path.join(BACKUP_DIR, f));
      const pair = f.replace('data-items-', 'data-abilities-');
      if (fs.existsSync(path.join(BACKUP_DIR, pair))) fs.rmSync(path.join(BACKUP_DIR, pair));
    }
    console.log(`Trimmed ${toDelete.length} old backup(s)`);
  }
}

function revert() {
  ensureBackupDir();
  const pivot = fs.readdirSync(BACKUP_DIR).filter(f => f.startsWith('data-items-')).sort();
  if (!pivot.length) { console.error('No backups found.'); process.exit(1); }
  const latest = pivot[pivot.length - 1];
  fs.copyFileSync(path.join(BACKUP_DIR, latest), DATA_ITEMS);
  console.log(`Restored data-items.js from ${latest}`);

  const ts   = latest.replace('data-items-', '').replace('.js', '');
  const pair = path.join(BACKUP_DIR, `data-abilities-${ts}.js`);
  if (fs.existsSync(pair)) {
    fs.copyFileSync(pair, DATA_ABILITIES);
    console.log(`Restored data-abilities.js from data-abilities-${ts}.js`);
  }
}

// ── Helpers ──────────────────────────────────────────────────────────────────

function fetch(url) {
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { 'User-Agent': 'WFMasteryTracker/1.0' } }, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location)
        return fetch(res.headers.location).then(resolve).catch(reject);
      if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode} for ${url}`));
      let data = '';
      res.on('data', c => data += c);
      res.on('end', () => resolve(data));
    }).on('error', reject);
  });
}

function fetchBinary(url, notFoundOk = false) {
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { 'User-Agent': 'WFMasteryTracker/1.0' } }, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location)
        return fetchBinary(res.headers.location, notFoundOk).then(resolve).catch(reject);
      if (res.statusCode === 404 && notFoundOk) { res.resume(); return resolve(null); }
      if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode}`));
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks)));
    }).on('error', reject);
  });
}

async function downloadWikiImage(wikiFilename, destPath) {
  if (fs.existsSync(destPath)) return 'exists';
  const url  = `https://wiki.warframe.com/w/Special:FilePath/${encodeURIComponent(wikiFilename)}`;
  const data = await fetchBinary(url, true);
  if (data === null) return 'not-found';
  fs.mkdirSync(path.dirname(destPath), { recursive: true });
  fs.writeFileSync(destPath, data);
  return 'downloaded';
}

function nodeToJs(node) {
  if (!node) return null;
  switch (node.type) {
    case 'NumericLiteral': return node.value;
    case 'StringLiteral': {
      const r = node.raw;
      if (r[0] === '"' || r[0] === "'") return r.slice(1, -1);
      if (r.startsWith('[[')) return r.slice(2, -2);
      return r;
    }
    case 'BooleanLiteral': return node.value;
    case 'NilLiteral':     return null;
    case 'UnaryExpression':
      return node.operator === '-' ? -nodeToJs(node.argument) : nodeToJs(node.argument);
    case 'TableConstructorExpression': {
      const hasNamed = node.fields.some(f => f.type === 'TableKeyString' || f.type === 'TableKey');
      if (!hasNamed) return node.fields.map(f => nodeToJs(f.value));
      const obj = {};
      let idx = 1;
      for (const field of node.fields) {
        if (field.type === 'TableKeyString')    obj[field.key.name]     = nodeToJs(field.value);
        else if (field.type === 'TableKey')     obj[nodeToJs(field.key)] = nodeToJs(field.value);
        else                                    obj[idx++]              = nodeToJs(field.value);
      }
      return obj;
    }
    default: return null;
  }
}

// ── Category derivation ───────────────────────────────────────────────────────

function deriveCategory(name) {
  if (name.includes('Prime')) return 'Prime';
  if (name.includes('Umbra')) return 'Umbra';
  return 'Base';
}

// Trailing comment on WARFRAMES lines accepted from the wiki before WFCD had them.
const WIKI_ONLY_MARK = '// wiki-only: awaiting WFCD';

// Build a stub data-items.js line — user must fill in the obtain string.
function makeStubLine(name, wikiOnly = false) {
  const cat      = deriveCategory(name);
  const tradable = cat === 'Prime' ? ',1' : '';
  return `  ['${name}','${cat}','TODO: obtain method',30${tradable}],` + (wikiOnly ? ` ${WIKI_ONLY_MARK}` : '');
}

// Names of WARFRAMES entries still carrying WIKI_ONLY_MARK.
function getWikiOnlyMarked() {
  if (!fs.existsSync(DATA_ITEMS)) return [];
  const js = fs.readFileSync(DATA_ITEMS, 'utf-8');
  const out = [];
  for (const line of js.split('\n')) {
    if (!line.includes(WIKI_ONLY_MARK)) continue;
    const m = line.match(/^\s*\['([^']+)'/);
    if (m) out.push(m[1]);
  }
  return out;
}

// Strip WIKI_ONLY_MARK from the given names' lines (they're now confirmed by WFCD).
function clearWikiOnlyMarks(names) {
  let js = fs.readFileSync(DATA_ITEMS, 'utf-8');
  for (const name of names) {
    const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    js = js.replace(new RegExp(`^(\\s*\\['${esc}',.*?)\\s*${WIKI_ONLY_MARK.replace(/[/]/g, '\\/')}`, 'm'), '$1');
  }
  fs.writeFileSync(DATA_ITEMS, js, 'utf-8');
}

// ── WFCD extraction ───────────────────────────────────────────────────────────

function extractFromWfcd() {
  if (!fs.existsSync(WFCD_WARFRAMES))
    throw new Error('@wfcd/items not installed — run: npm install @wfcd/items');
  const raw = JSON.parse(fs.readFileSync(WFCD_WARFRAMES, 'utf-8'));
  const wf  = raw.filter(w => w.category === 'Warframes' && !isWfcdNoise(w));
  return new Map(wf.map(w => [w.name, w]));
}

// ── Wiki extraction ───────────────────────────────────────────────────────────

// Returns:
//   standard : Map<name, { vaulted, abilities: string[]|null }>  — regular warframes
//   paired   : [{ combinedName, members, vaulted, memberAbilities }]  — duo frames sharing one slot
//   special  : [{ name, entry }]  — solo _IgnoreEntry frames needing manual review
//   subsumed : Map<abilityName, sourceFrame>  — Helminth subsume ability per base frame
async function extractFromWiki() {
  console.log('  Fetching wiki Module:Warframes/data…');
  const lua = await fetch(WIKI_URL);
  console.log(`  Received ${(lua.length / 1024).toFixed(1)} KB`);

  const ast     = luaparse.parse(lua, { scope: false, luaVersion: '5.1' });
  const retStmt = ast.body.find(s => s.type === 'ReturnStatement');
  if (!retStmt) throw new Error('No return statement found in wiki Lua module');

  const root      = nodeToJs(retStmt.arguments[0]);
  const wfSection = root.Warframes;
  if (!wfSection) throw new Error('Warframes key not found in wiki module');

  const standard = new Map();
  const ignored  = new Map(); // name → entry, for _IgnoreEntry ones

  for (const [name, entry] of Object.entries(wfSection)) {
    if (ALWAYS_EXCLUDE.has(name)) continue;
    if (entry._IgnoreEntry) {
      ignored.set(name, entry);
    } else {
      const abilities = Array.isArray(entry.Abilities)
        ? entry.Abilities.filter(a => typeof a === 'string')
        : null;
      standard.set(name, { vaulted: entry.Vaulted === true, abilities });
    }
  }

  // Group ignored entries by their Link value.
  // Multiple entries sharing a Link → paired duo (one shared slot).
  // A solo entry → special case requiring manual review.
  const byLink = new Map();
  for (const [name, entry] of ignored) {
    const link = entry.Link || name;
    if (!byLink.has(link)) byLink.set(link, []);
    byLink.get(link).push({ name, entry });
  }

  // Helminth subsume ability per frame — the wiki `Subsumed` field (WFCD has no equivalent).
  // `Link` resolves sub-entries to the page/frame name data-items.js uses: "Sirius & Orion#Orion" and
  // "Sevagoth/Abilities" (Sevagoth's Shadow) → strip from the first # or /. Prime/Umbra forms share the
  // base frame's ability, so only base frames are sources. Unreleased frames are filtered out later by
  // requiring the source frame to be tracked in data-items.js.
  const subsumed = new Map(); // ability → source frame
  for (const [name, entry] of Object.entries(wfSection)) {
    if (typeof entry.Subsumed !== 'string' || !entry.Subsumed) continue;
    if (/ Prime\b|Umbra/.test(name)) continue;
    const source = (entry.Link || name).split(/[#/]/)[0];
    if (!subsumed.has(entry.Subsumed)) subsumed.set(entry.Subsumed, source);
  }

  const paired  = [];
  const special = [];
  for (const [link, group] of byLink) {
    // A link containing "/" is a subpage (e.g. "Sevagoth/Abilities") — this means
    // the entries are ability sub-forms of an existing warframe, not a new standalone frame.
    if (link.includes('/')) continue;

    if (group.length > 1) {
      const vaulted = group.every(g => g.entry.Vaulted === true);
      const memberAbilities = group.map(g => ({
        name:      g.name,
        abilities: Array.isArray(g.entry.Abilities)
          ? g.entry.Abilities.filter(a => typeof a === 'string')
          : null,
      }));
      paired.push({ combinedName: link, members: group.map(g => g.name), vaulted, memberAbilities });
    } else {
      special.push({ name: group[0].name, entry: group[0].entry });
    }
  }

  return { standard, paired, special, subsumed };
}

// ── relics.js corroboration ───────────────────────────────────────────────────

// Returns a Set of prime item names that have active (non-vaulted) relic drops.
// Used to corroborate wiki-only new primes as genuinely released.
function getActiveRelicItems() {
  const relicsJs = path.join(__dirname, '..', 'data', 'data-relics.js');
  if (!fs.existsSync(relicsJs)) return new Set();
  const js  = fs.readFileSync(relicsJs, 'utf-8');
  const out = new Set();
  // RELIC_DROPS lines: ["Item Name",[0,[{...}]]] — second element is array starting with isVaulted
  for (const m of js.matchAll(/\["([^"]+)",\[0,/g)) out.add(m[1]);
  return out;
}

// ── data-items.js readers ─────────────────────────────────────────────────────

// Returns Map<name, obtainString> for all warframes in data-items.js.
function getExistingWarframes() {
  if (!fs.existsSync(DATA_ITEMS)) return new Map();
  const js  = fs.readFileSync(DATA_ITEMS, 'utf-8');
  const out = new Map();
  for (const m of js.matchAll(/^\s*\['([^']+)','(?:Base|Prime|Umbra)','([^']*)'/gm))
    out.set(m[1], m[2]);
  return out;
}

function getVaultedWF() {
  if (!fs.existsSync(DATA_ITEMS)) return new Set();
  const js    = fs.readFileSync(DATA_ITEMS, 'utf-8');
  const match = js.match(/const VAULTED_WF = new Set\(\[([\s\S]*?)\]\)/);
  if (!match) return new Set();
  const out = new Set();
  for (const m of match[1].matchAll(/'([^']+)'/g)) out.add(m[1]);
  return out;
}

// ── data-abilities.js reader / writer ────────────────────────────────────────

function getExistingAbilities() {
  if (!fs.existsSync(DATA_ABILITIES)) return new Map();
  const js  = fs.readFileSync(DATA_ABILITIES, 'utf-8');
  const out = new Map();
  for (const m of js.matchAll(/^\s+"([^"]+)":\s*\[([^\]]+)\]/gm)) {
    const abilities = [...m[2].matchAll(/"([^"]+)"/g)].map(a => a[1]);
    out.set(m[1], abilities);
  }
  return out;
}

// newEntries: [{ name, abilities: string[] }]
function applyAbilityChanges(newEntries) {
  let js = fs.readFileSync(DATA_ABILITIES, 'utf-8');

  for (const { name, abilities } of newEntries) {
    const line = `  "${name}": [${abilities.map(a => `"${a}"`).join(', ')}],\n`;

    // For primes: insert right after the base variant's line
    if (name.endsWith(' Prime')) {
      const base      = name.slice(0, -6);
      const baseStart = js.indexOf(`  "${base}": [`);
      if (baseStart !== -1) {
        const baseEnd = js.indexOf('\n', baseStart) + 1;
        js = js.slice(0, baseEnd) + line + js.slice(baseEnd);
        continue;
      }
    }

    // Fallback: insert alphabetically before the first entry whose name sorts after this one
    const allEntries = [...js.matchAll(/^  "([^"]+)":/gm)];
    let insertPos = -1;
    for (const m of allEntries) {
      if (m[1].toLowerCase() > name.toLowerCase()) { insertPos = m.index; break; }
    }
    if (insertPos !== -1) {
      js = js.slice(0, insertPos) + line + js.slice(insertPos);
    } else {
      // Append before the closing }; of WARFRAME_ABILITIES
      const closePos = js.lastIndexOf('\n};');
      if (closePos !== -1) js = js.slice(0, closePos + 1) + line + js.slice(closePos + 1);
    }
  }

  fs.writeFileSync(DATA_ABILITIES, js, 'utf-8');
}

// ── HELMINTH_OF_IDS reader / writer ──────────────────────────────────────────

// Returns { names: Set<lowercased ability>, nextLocalId } from HELMINTH_OF_IDS in data-abilities.js.
// Local IDs (< 7000) are ours; ≥ 7000 are real Overframe IDs.
function getHelminthAbilities() {
  const js    = fs.readFileSync(DATA_ABILITIES, 'utf-8');
  const block = js.match(/const HELMINTH_OF_IDS = \{([\s\S]*?)\n\};/);
  if (!block) throw new Error('HELMINTH_OF_IDS not found in data-abilities.js');
  const names = new Set();
  let maxLocal = 999;
  for (const m of block[1].matchAll(/^\s*"([^"]+)":\s*\{\s*id:\s*(\d+)/gm)) {
    names.add(m[1].toLowerCase());
    const id = Number(m[2]);
    if (id < 7000) maxLocal = Math.max(maxLocal, id);
  }
  return { names, nextLocalId: maxLocal + 1 };
}

function makeHelminthLine(ability, source, id) {
  return `  ${`"${ability}":`.padEnd(24)}{ id: ${id}, source: ${`"${source}"`.padEnd(11)} },`;
}

// entries: [{ ability, source, id }] — inserted at the end of the warframe-sourced section,
// i.e. just above the "Helminth-native abilities" comment.
function applyHelminthChanges(entries) {
  let js = fs.readFileSync(DATA_ABILITIES, 'utf-8');
  const anchor = js.indexOf('  // ── Helminth-native abilities');
  if (anchor === -1) throw new Error('Helminth-native section marker not found in HELMINTH_OF_IDS');
  const eol   = js.includes('\r\n') ? '\r\n' : '\n';
  const lines = entries.map(e => makeHelminthLine(e.ability, e.source, e.id) + eol).join('');
  js = js.slice(0, anchor) + lines + js.slice(anchor);
  fs.writeFileSync(DATA_ABILITIES, js, 'utf-8');
}

// ── WARFRAMES inserter ────────────────────────────────────────────────────────

function applyWarframeStubs(stubs) {
  let src = fs.readFileSync(DATA_ITEMS, 'utf-8');
  const marker = 'const WARFRAMES = [';
  const start  = src.indexOf(marker);
  if (start === -1) { console.error('WARFRAMES array not found in data-items.js'); process.exit(1); }
  const rest   = src.slice(start);
  const endRel = rest.search(/\n\];/);
  if (endRel === -1) { console.error('End of WARFRAMES array not found'); process.exit(1); }
  const insertAt = start + endRel;
  src = src.slice(0, insertAt) + '\n' + stubs.join('\n') + src.slice(insertAt);
  fs.writeFileSync(DATA_ITEMS, src, 'utf-8');
  console.log(`  Inserted ${stubs.length} stub(s) into data-items.js (WARFRAMES)`);
}

// ── VAULTED_WF writer ─────────────────────────────────────────────────────────

function applyVaultedChanges(toAdd, toRemove) {
  const js      = fs.readFileSync(DATA_ITEMS, 'utf-8');
  const MARKER  = 'const VAULTED_WF = new Set([';
  const start   = js.indexOf(MARKER);
  if (start === -1) throw new Error('VAULTED_WF not found in data-items.js');
  const rest    = js.slice(start);
  const endM    = rest.match(/\n\]\);/);
  if (!endM) throw new Error('End of VAULTED_WF not found');
  const blockEnd = start + endM.index + endM[0].length;

  const block = js.slice(start, blockEnd);
  const names = new Set();
  for (const m of block.matchAll(/'([^']+)'/g)) names.add(m[1]);

  for (const n of toAdd)    names.add(n);
  for (const n of toRemove) names.delete(n);

  const sorted   = [...names].sort();
  const PER_LINE = 5;
  let newBlock   = MARKER + '\n';
  for (let i = 0; i < sorted.length; i += PER_LINE)
    newBlock += '  ' + sorted.slice(i, i + PER_LINE).map(n => `'${n}'`).join(',') + ',\n';
  newBlock += ']);';

  const updated = js.slice(0, start) + newBlock + js.slice(blockEnd);
  fs.writeFileSync(DATA_ITEMS, updated, 'utf-8');
}

// ── Main ──────────────────────────────────────────────────────────────────────

async function main() {
  const args     = process.argv.slice(2);
  const wfcdOnly = args.includes('--wfcd-only');
  const wikiOnly = args.includes('--wiki-only');
  const apply    = args.includes('--apply');
  // --accept-wiki "A,B" or --accept-wiki=A,B : wiki-only frames confirmed released by the user.
  const awIdx    = args.findIndex(a => a === '--accept-wiki' || a.startsWith('--accept-wiki='));
  const awRaw    = awIdx === -1 ? '' : (args[awIdx].includes('=') ? args[awIdx].split('=').slice(1).join('=') : (args[awIdx + 1] || ''));
  const acceptWiki = new Set(awRaw.split(',').map(s => s.trim()).filter(Boolean));
  // Accepting wiki-only frames needs the wiki list even when WFCD has new frames of its own.
  const showAll  = args.includes('--all') || acceptWiki.size > 0;
  const doImages = args.includes('--images');

  if (args.includes('--revert')) { revert(); return; }

  const existing       = getExistingWarframes(); // Map<name, obtainStr>
  const existingNames  = new Set(existing.keys());
  const currentVaulted = getVaultedWF();

  // ── Source selection ──────────────────────────────────────────────
  let wfNames;                   // Map<name, { vaulted: bool, abilities: string[]|null }>
  let wfNamesSource = 'wiki';    // 'wiki' or 'WFCD' — used to tag ability gap sources
  let wfcdNames = new Set();     // names confirmed by WFCD (used to flag wiki-only entries)
  let wikiPaired  = [];          // [{ combinedName, members, vaulted }]
  let wikiSpecial = [];          // [{ name, entry }]
  let wikiSubsumed = null;       // Map<ability, sourceFrame> — wiki only; null if not fetched

  const wfcdAbilities = v =>
    Array.isArray(v.abilities) ? v.abilities.map(a => a.name).filter(Boolean) : null;

  if (wikiOnly) {
    console.log('Wiki-only mode');
    const wiki  = await extractFromWiki();
    wfNames     = wiki.standard;
    wikiPaired  = wiki.paired;
    wikiSpecial = wiki.special;
    wikiSubsumed = wiki.subsumed;
  } else {
    console.log('Checking WFCD…');
    const wfcdMap = extractFromWfcd();
    wfcdNames     = new Set(wfcdMap.keys());
    const wfcdNew = [...wfcdMap.keys()].filter(n => !existingNames.has(n));
    console.log(`  WFCD: ${wfcdMap.size} warframes, ${wfcdNew.length} new vs data-items.js`);
    wfcdNew.forEach(n => console.log(`    + ${n}`));

    if (!wfcdOnly && (wfcdNew.length === 0 || showAll)) {
      if (wfcdNew.length === 0) console.log('  No new warframes in WFCD — checking wiki for updates…');
      else                      console.log('  Fetching wiki data…');
      try {
        const wiki  = await extractFromWiki();
        wikiPaired  = wiki.paired;
        wikiSpecial = wiki.special;
        wikiSubsumed = wiki.subsumed;
        const wikiNew = [...wiki.standard.keys()].filter(n => !existingNames.has(n));
        console.log(`  Wiki: ${wiki.standard.size} warframes, ${wikiNew.length} new vs data-items.js`);
        wikiNew.forEach(n => console.log(`    + ${n}`));
        wfNames = wiki.standard;
      } catch (e) {
        console.warn(`  Wiki fetch failed (${e.message}) — using WFCD only`);
        wfNames = new Map([...wfcdMap.entries()].map(([n, v]) => [n, {
          vaulted: false, abilities: wfcdAbilities(v),
        }]));
        wfNamesSource = 'WFCD';
      }
    } else {
      wfNames = new Map([...wfcdMap.entries()].map(([n, v]) => [n, {
        vaulted: !!v.vaulted, abilities: wfcdAbilities(v),
      }]));
      wfNamesSource = 'WFCD';
      // WFCD has no subsume data, so new WFCD frames still need the wiki for their Helminth ability.
      if (!wfcdOnly) {
        try {
          console.log('  Fetching wiki for Helminth subsume abilities…');
          wikiSubsumed = (await extractFromWiki()).subsumed;
        } catch (e) {
          console.warn(`  Wiki fetch failed (${e.message}) — skipping Helminth subsume check`);
        }
      }
    }
  }

  // ── New warframe detection ────────────────────────────────────────
  const newWarframes = [...wfNames.keys()].filter(n => !existingNames.has(n)).sort();

  const activeRelicItems = getActiveRelicItems();
  const confirmedNew     = newWarframes.filter(n => wfcdNames.has(n) || wikiOnly);
  const relicsCorroborated = newWarframes.filter(n => !wfcdNames.has(n) && !wikiOnly && activeRelicItems.has(n));
  const unverifiedAll      = newWarframes.filter(n => !wfcdNames.has(n) && !wikiOnly && !activeRelicItems.has(n));
  const acceptedWikiOnly   = unverifiedAll.filter(n => acceptWiki.has(n));
  const unverifiedNew      = unverifiedAll.filter(n => !acceptWiki.has(n));
  const readyToAdd         = [...confirmedNew, ...relicsCorroborated, ...acceptedWikiOnly].sort();
  const isAcceptedWikiOnly = n => acceptedWikiOnly.includes(n);
  for (const n of acceptWiki) {
    if (!acceptedWikiOnly.includes(n)) {
      const why = existingNames.has(n) ? 'already in data-items.js'
        : wfcdNames.has(n) || activeRelicItems.has(n) ? 'already confirmed — added without needing --accept-wiki'
        : 'not found on the wiki (check the exact name)';
      console.log(`  --accept-wiki: "${n}" ignored — ${why}`);
    }
  }

  // Previously accepted wiki-only frames that WFCD now lists: their marker can go.
  const wikiOnlyMarked   = getWikiOnlyMarked();
  const nowInWfcd        = wikiOnlyMarked.filter(n => wfcdNames.has(n));
  const stillAwaiting    = wikiOnlyMarked.filter(n => !wfcdNames.has(n));

  // Paired duo entries new to data-items.js (neither combined name nor any member present)
  const newPaired = wikiPaired.filter(p =>
    !existingNames.has(p.combinedName) && p.members.every(m => !existingNames.has(m))
  );
  // Solo _IgnoreEntry entries not yet in data-items.js
  const newSpecial = wikiSpecial.filter(p => !existingNames.has(p.name));

  const totalNew = newWarframes.length + newPaired.length + newSpecial.length;

  console.log('\n' + '─'.repeat(60));
  console.log(`\nNew warframes (${totalNew}):`);
  if (totalNew === 0) {
    console.log('  None — data-items.js is up to date.');
  } else {
    if (readyToAdd.length) {
      const src = n => wfcdNames.has(n) ? 'WFCD' : isAcceptedWikiOnly(n) ? 'wiki — accepted via --accept-wiki' : 'wiki+relics';
      console.log('  Confirmed new (will be inserted by --apply):');
      console.log();
      for (const name of readyToAdd) console.log(`  ${makeStubLine(name)}  // ${src(name)}`);
      console.log();
    }
    if (newPaired.length) {
      console.log('  Dual-form warframes — inserted as a single combined entry by --apply:');
      console.log();
      for (const p of newPaired) {
        console.log(`  ${makeStubLine(p.combinedName)}  // forms: ${p.members.join(', ')}`);
      }
      console.log();
    }
    if (newSpecial.length) {
      console.log('  Special wiki entries (non-standard acquisition) — verify before adding manually:');
      console.log();
      for (const s of newSpecial) console.log(`  # ${makeStubLine(s.name)}`);
      console.log();
    }
    if (unverifiedNew.length) {
      console.log('  Wiki-only, not in WFCD or relics.js — may be unreleased, verify before adding:');
      console.log('  (if released in game, re-run with --accept-wiki "Name,Name" to insert them)');
      console.log();
      for (const name of unverifiedNew) console.log(`  # ${makeStubLine(name)}`);
      console.log();
    }
    if (readyToAdd.length || newPaired.length)
      console.log('  NOTE: After inserting, fill in TODO obtain methods. For new active primes also update CIRCUIT_WF_SCHEDULE and OVERFRAME_MAP.');
  }

  // ── VAULTED_WF sync ───────────────────────────────────────────────
  // A prime belongs in VAULTED_WF only if:
  //   - the source says it's vaulted
  //   - it's already in data-items.js
  //   - its obtain string is plain 'Relics' (no perma-unvaulted / Baro note)
  const primes = [...wfNames.keys()].filter(n => n.includes('Prime'));
  const shouldBeVaulted = new Set(
    primes.filter(n => {
      if (!wfNames.get(n).vaulted) return false;
      const obtain = existing.get(n) ?? '';
      return !OBTAIN_PERMA_ACCESSIBLE_RE.test(obtain);
    })
  );
  const toAdd    = [...shouldBeVaulted].filter(n => !currentVaulted.has(n) && existingNames.has(n)).sort();
  const toRemove = [...currentVaulted].filter(n => !shouldBeVaulted.has(n)).sort();

  console.log('\n' + '─'.repeat(60));
  console.log(`\nVAULTED_WF changes (${toAdd.length + toRemove.length}):`);
  if (!toAdd.length && !toRemove.length) {
    console.log('  None — VAULTED_WF is already in sync.');
  } else {
    toAdd.forEach(n    => console.log(`  + add:    ${n}`));
    toRemove.forEach(n => console.log(`  - remove: ${n}`));
  }

  // ── WARFRAME_ABILITIES sync ───────────────────────────────────────
  const existingAbilities = getExistingAbilities();
  const abilityGaps = [];

  for (const name of [...new Set([...existingNames, ...readyToAdd])].sort()) {
    if (existingAbilities.has(name)) continue;
    if (ALWAYS_EXCLUDE.has(name)) continue;

    // For primes: copy abilities from the base variant
    if (name.endsWith(' Prime')) {
      const base      = name.slice(0, -6);
      const baseAbils = existingAbilities.get(base) ?? (wfNames.get(base)?.abilities ?? null);
      if (baseAbils) {
        abilityGaps.push({ name, abilities: baseAbils, source: `from ${base}` });
        continue;
      }
    }

    // Use abilities from wfNames (WFCD or wiki depending on which source was loaded)
    const knownAbils = wfNames.get(name)?.abilities ?? null;
    if (knownAbils && knownAbils.length) {
      abilityGaps.push({ name, abilities: knownAbils, source: wfNamesSource });
      continue;
    }

    // Paired duo warframe — abilities live under member names, not the combined name.
    // If all members are already in WARFRAME_ABILITIES (or can be derived), skip the combined entry.
    const pairedEntry = wikiPaired.find(p => p.combinedName === name);
    if (pairedEntry) {
      for (const ma of (pairedEntry.memberAbilities ?? [])) {
        if (existingAbilities.has(ma.name)) continue;
        if (ma.abilities?.length) {
          abilityGaps.push({ name: ma.name, abilities: ma.abilities, source: `wiki (form of ${name})` });
        } else {
          abilityGaps.push({ name: ma.name, abilities: ['TODO', 'TODO', 'TODO', 'TODO'], source: `unknown — check wiki (form of ${name})` });
        }
      }
      continue; // never report the combined name itself
    }

    // For items that look like "A & B" and both members are already present, skip silently
    if (name.includes(' & ')) {
      const members = name.split(' & ');
      if (members.every(m => existingAbilities.has(m))) continue;
    }

    abilityGaps.push({ name, abilities: ['TODO', 'TODO', 'TODO', 'TODO'], source: 'unknown — check wiki' });
  }

  const autoApplicable = abilityGaps.filter(g => !g.abilities.includes('TODO'));

  console.log('\n' + '─'.repeat(60));
  console.log(`\nWARFRAME_ABILITIES gaps (${abilityGaps.length}):`);
  if (!abilityGaps.length) {
    console.log('  None — data-abilities.js is up to date.');
  } else {
    console.log('  Add to WARFRAME_ABILITIES in data-abilities.js:');
    console.log();
    for (const { name, abilities, source } of abilityGaps) {
      const line = `  "${name}": [${abilities.map(a => `"${a}"`).join(', ')}],`;
      console.log(`  ${line}  // ${source}`);
    }
    console.log();
  }

  // ── HELMINTH_OF_IDS sync ──────────────────────────────────────────
  // Subsume abilities (wiki `Subsumed` field) whose source frame is tracked — including frames this
  // run inserts — but which the Helminth page doesn't list yet. Gating on tracked frames keeps
  // unreleased wiki entries out. Names compare case-insensitively ("Well of Life" vs "Well Of Life").
  const helminthGaps = [];
  if (wikiSubsumed) {
    const trackedFrames = new Set([...existingNames, ...readyToAdd, ...newPaired.map(p => p.combinedName)]);
    const helminth = getHelminthAbilities();
    let nextId = helminth.nextLocalId;
    for (const [ability, source] of [...wikiSubsumed].sort(([a], [b]) => a.localeCompare(b))) {
      if (helminth.names.has(ability.toLowerCase())) continue;
      if (!trackedFrames.has(source)) continue;
      helminthGaps.push({ ability, source, id: nextId++ });
    }
  }

  console.log('\n' + '─'.repeat(60));
  console.log(`\nHELMINTH_OF_IDS gaps (${helminthGaps.length}):`);
  if (!wikiSubsumed) {
    console.log('  Skipped — subsume data only comes from the wiki (WFCD has none).');
  } else if (!helminthGaps.length) {
    console.log('  None — every tracked frame\'s subsume ability is listed.');
  } else {
    console.log('  Subsume abilities to add to HELMINTH_OF_IDS in data-abilities.js (local IDs):');
    console.log();
    for (const g of helminthGaps) console.log(`  ${makeHelminthLine(g.ability, g.source, g.id)}`);
    console.log();
  }

  // ── Apply ─────────────────────────────────────────────────────────
  const newStubs           = [
    ...readyToAdd.map(n => makeStubLine(n, isAcceptedWikiOnly(n))),
    ...newPaired.map(p => makeStubLine(p.combinedName)),
  ];
  const hasNewWarframes    = newStubs.length > 0;
  const hasVaultedChanges  = toAdd.length + toRemove.length > 0;
  const hasAbilityChanges  = autoApplicable.length > 0;
  const hasManualAbilities = abilityGaps.length > autoApplicable.length;
  const hasHelminthChanges = helminthGaps.length > 0;
  const hasWikiConfirmed   = nowInWfcd.length > 0;
  const hasAnyChanges      = hasNewWarframes || hasVaultedChanges || hasAbilityChanges || hasHelminthChanges || hasWikiConfirmed;

  if (wikiOnlyMarked.length && !wikiOnly) {
    console.log('\n' + '─'.repeat(60));
    console.log(`\nWiki-only entries now confirmed by WFCD (${nowInWfcd.length}):`);
    if (nowInWfcd.length) {
      nowInWfcd.forEach(n => console.log(`  ✓ ${n}  — --apply removes the "${WIKI_ONLY_MARK}" marker`));
    } else {
      console.log('  None yet.');
    }
    if (stillAwaiting.length) console.log(`  Still awaiting WFCD: ${stillAwaiting.join(', ')}`);
  }

  console.log('\n' + '─'.repeat(60));
  console.log(`${totalNew} new warframes | ${toAdd.length + toRemove.length} vaulted changes | ${abilityGaps.length} ability gaps | ${helminthGaps.length} helminth gaps`);

  if (!hasAnyChanges && !hasManualAbilities) {
    console.log('Nothing to update.');
  } else if (apply) {
    if (hasAnyChanges) {
      console.log('\nApplying changes…');
      saveBackup();
      if (hasNewWarframes) {
        applyWarframeStubs(newStubs);
      }
      if (hasWikiConfirmed) {
        clearWikiOnlyMarks(nowInWfcd);
        console.log(`  data-items.js updated (wiki-only marker cleared: ${nowInWfcd.join(', ')})`);
      }
      if (hasVaultedChanges) {
        applyVaultedChanges(toAdd, toRemove);
        console.log('  data-items.js updated (VAULTED_WF)');
      }
      if (hasAbilityChanges) {
        applyAbilityChanges(autoApplicable);
        console.log(`  data-abilities.js updated (+${autoApplicable.length} entries)`);
      }
      if (hasHelminthChanges) {
        applyHelminthChanges(helminthGaps);
        console.log(`  data-abilities.js updated (HELMINTH_OF_IDS +${helminthGaps.length})`);
      }
      if (hasManualAbilities) {
        const n = abilityGaps.length - autoApplicable.length;
        console.log(`  ${n} ability entry/entries still need manual input (TODO placeholders above).`);
      }
    } else if (hasManualAbilities) {
      console.log('\nNo auto-derivable changes — fill in the TODO abilities above, then re-run --apply.');
    }
  } else {
    const parts = [];
    if (hasNewWarframes)   parts.push(`${newStubs.length} new warframe stub(s)`);
    if (hasWikiConfirmed)  parts.push(`${nowInWfcd.length} wiki-only marker(s) cleared`);
    if (hasVaultedChanges) parts.push(`${toAdd.length + toRemove.length} VAULTED_WF change(s)`);
    if (hasAbilityChanges) parts.push(`${autoApplicable.length} abilities`);
    if (hasHelminthChanges) parts.push(`${helminthGaps.length} Helminth subsume abilit${helminthGaps.length === 1 ? 'y' : 'ies'}`);
    if (hasManualAbilities && !hasAnyChanges)
      console.log('\nNo auto-derivable changes — fill in the TODO abilities above, then re-run --apply.');
    else if (parts.length)
      console.log(`Run with --apply to write: ${parts.join(', ')}.`);
  }

  // ── Image download ────────────────────────────────────────────────
  // Scans all tracked warframes for missing image files — not just newly-detected ones.
  // Also runs automatically during --apply so new stubs get their images in the same pass.
  if (doImages || apply) {
    const IMAGES_DIR = path.join(__dirname, '..', 'Images', 'warframes');
    // `existing` was read before any stubs were inserted, so add this run's new names explicitly.
    const tracked = new Set(existing.keys());
    if (apply) {
      readyToAdd.forEach(n => tracked.add(n));
      newPaired.forEach(p => tracked.add(p.combinedName));
    }
    const missing = [...tracked].filter(name => {
      const dest = path.join(IMAGES_DIR, name.replace(/ /g, '') + 'Helmet.png');
      return !fs.existsSync(dest);
    });
    if (!missing.length) {
      console.log('\nAll warframe images already present.');
    } else {
      let downloaded = 0, notFound = 0;
      console.log(`\n── Downloading warframe images (${missing.length} missing) ────────────────────`);
      for (const name of missing) {
        const filename = name.replace(/ /g, '') + 'Helmet.png';
        const destPath = path.join(IMAGES_DIR, filename);
        try {
          const result = await downloadWikiImage(filename, destPath);
          const icon = result === 'downloaded' ? '✓' : result === 'exists' ? '=' : '?';
          console.log(`  ${icon} ${name}: ${result}`);
          if (result === 'downloaded') downloaded++;
          else if (result === 'not-found') notFound++;
        } catch (e) {
          console.error(`  ✗ ${name}: FAILED — ${e.message}`);
          notFound++;
        }
      }
      console.log(`\n  Downloaded: ${downloaded}  Not found on wiki: ${notFound}`);
      if (apply && notFound > 0)
        console.log(`  ${notFound} image(s) not yet on wiki — re-run with --images once available.`);
    }

    // Helminth ability icons — picks up any just added to HELMINTH_OF_IDS above (no-op if none missing)
    try {
      await downloadAbilityIcons();
    } catch (e) {
      console.warn(`  Ability icon download failed (${e.message}) — run: node dev/update-ability-images.js`);
    }
  }
}

main().then(() => process.exit(0)).catch(err => { console.error('ERROR:', err.message); process.exit(1); });
