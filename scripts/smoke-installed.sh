#!/usr/bin/env bash
# Run from source after npm ci. Optionally test exact tarball bytes.
set -euo pipefail
exec </dev/null
IFS=: read -ra dirs <<< "$PATH"
host_path=()
for dir in "${dirs[@]}"; do
  case "$dir" in
    */node_modules/.bin|*/node_modules/.bin/) ;;
    /*) host_path+=("$dir") ;;
  esac
done
PATH=$(IFS=:; printf '%s' "${host_path[*]}")
pi=$(command -v pi) || { printf 'Install Pi on PATH before running this smoke.\n' >&2; exit 1; }
repo=$(cd "$(dirname "$0")/.." && pwd -P)
scratch=$(mktemp -d "${TMPDIR:-/tmp}/pi-muse-smoke.XXXXXX")
scratch=$(cd "$scratch" && pwd -P)
printf 'Installed Pi: %s\nSmoke evidence: %s\n' "$pi" "$scratch"
mkdir -p "$scratch"/{home,config,data/muse/model-catalog,cache,npm-cache,state,runtime,tmp,agent/npm,cwd}
chmod 700 "$scratch/runtime"
clean=(env -i "PATH=$PATH" "HOME=$scratch/home" "TMPDIR=$scratch/tmp"
  "XDG_CONFIG_HOME=$scratch/config" "XDG_CONFIG_DIRS=$scratch/config"
  "XDG_DATA_HOME=$scratch/data" "XDG_DATA_DIRS=$scratch/data"
  "XDG_CACHE_HOME=$scratch/cache" "XDG_STATE_HOME=$scratch/state" "XDG_RUNTIME_DIR=$scratch/runtime"
  "PI_CODING_AGENT_DIR=$scratch/agent" "PI_CODING_AGENT_SESSION_DIR=$scratch/agent/sessions"
  "npm_config_cache=$scratch/npm-cache" MUSE_NO_AUTO_UPDATE=1 PI_OFFLINE=1 PI_TELEMETRY=0 PI_SKIP_VERSION_CHECK=1 CI=1
  "PI_MUSE_TETHER_BINARY=$repo/tests/fixtures/catalog-discovery.py")

if (( $# > 1 )); then
  printf 'Usage: %s [package.tgz]\n' "$0" >&2; exit 1
elif (( $# == 1 )); then
  archive=$(cd "$(dirname "$1")" && printf '%s/%s' "$PWD" "$(basename "$1")")
else
  (cd "$repo"; "${clean[@]}" npm pack --ignore-scripts --offline --json --pack-destination "$scratch") > "$scratch/pack.json"
  archive="$scratch/$(node -p 'require(process.argv[1])[0].filename' "$scratch/pack.json")"
fi
printf '%s\n' '{"packages":["npm:pi-muse-tether"]}' > "$scratch/agent/settings.json"
cd "$scratch/cwd"
# npm ci can leave tarballs without the packuments required by npm's offline
# resolver. Fetch the exact runtime pins from the archive, not the checkout.
specs=$(node -e '
  const {execFileSync} = require("node:child_process");
  const {name, dependencies} = JSON.parse(execFileSync("tar", ["-xOf", process.argv[1], "package/package.json"],
    {stdio:["ignore", "pipe", "inherit"]}));
  if (name !== "pi-muse-tether" || !Object.keys(dependencies ?? {}).length) throw new Error("Expected a pi-muse-tether tarball with runtime dependencies");
  for (const [name, version] of Object.entries(dependencies)) {
    if (!/^(?:@[a-z0-9._-]+\/)?[a-z0-9][a-z0-9._-]*$/.test(name) || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version))
      throw new Error("Smoke requires exact registry runtime dependency pins");
    console.log(`${name}@${version}`);
  }' "$archive")
mapfile -t dependencies <<< "$specs"
printf 'Populating fresh smoke npm cache: %s\n' "${dependencies[*]}"
"${clean[@]}" npm cache add "${dependencies[@]}" --prefer-online --ignore-scripts --no-audit --no-fund
"${clean[@]}" npm install --prefix "$scratch/agent/npm" --omit=dev --legacy-peer-deps \
  --offline --ignore-scripts --no-audit --no-fund "$archive"
if [[ -e "$scratch/agent/npm/node_modules/@earendil-works/pi-ai" ]]; then
  printf 'A local pi-ai install would hide host-loader failures.\n' >&2; exit 1
fi
"${clean[@]}" "$pi" --version | tee "$scratch/pi.version"
list() {
  local stage=$1 status=0
  shift
  "${clean[@]}" "$@" "$pi" -ns -np -nc --no-mcp --no-session --list-models pi-muse-tether \
    </dev/null > "$scratch/$stage.stdout" 2> "$scratch/$stage.stderr" || status=$?
  printf '%s\n' "$status" > "$scratch/$stage.exit"
  tee < "$scratch/$stage.stdout"
  tee < "$scratch/$stage.stderr" >&2
  (( status == 0 )) && ! grep -q '^Error:' "$scratch/$stage.stderr"
}
rows() { awk '$1 == "pi-muse-tether" {print $2}' "$scratch/$1.stdout"; }

list load env PI_MUSE_TETHER_LIVE=0
[[ $(rows load) == echo ]] || { printf 'Installed extension failed to load.\n' >&2; exit 1; }

# --list-models cannot see renderer registration. Probe the installed Pi loader,
# not the source extension or a fake ExtensionAPI, with the same tarball.
pi_dist=$(dirname "$(dirname "$(realpath "$pi")")")
installed="$scratch/agent/npm/node_modules/pi-muse-tether/index.ts"
registrations() {
  local stage=$1
  shift
  local probe
  read -r -d '' probe <<'JS' || [[ -n "$probe" ]]
import {pathToFileURL} from 'node:url';
import {strict as assert} from 'node:assert';
const {loadExtensions} = await import(pathToFileURL(process.argv[1]).href);
const {extensions,errors} = await loadExtensions([process.argv[2]], process.cwd());
assert.deepEqual(errors, []);
assert.equal(extensions.length, 1);
const e = extensions[0];
const keys = map => [...(map?.keys() ?? [])].sort();
const active = process.env.PI_MUSE_TETHER_NATIVE_SEARCH === '1' && process.env.PI_MUSE_TETHER_STRICT !== '1';
const renderers = keys(e.entryRenderers);
assert.deepEqual(renderers, active ? ['pi-muse-tether:native-search', 'pi-muse-tether:native-search-notice'] : []);
assert.deepEqual(keys(e.tools), ['provider_allowance']);
assert.deepEqual(keys(e.commands), ['muse-doctor', 'muse-login', 'tether-usage']);
if (active) {
  const example = {phase:'completed',status:'completed',query:'example',sources:[{title:'Example',url:'https://example.org/'}]};
  const row = e.entryRenderers.get('pi-muse-tether:native-search')({data:example}, {expanded:false}, undefined);
  assert.match(row.render(120).join('\n'), /Example.*https:\/\/example\.org\//);
}
console.log(JSON.stringify({renderers,tools:keys(e.tools),commands:keys(e.commands),handlers:keys(e.handlers)}));
JS
  "${clean[@]}" "$@" node --input-type=module -e "$probe" "$pi_dist/core/extensions/loader.js" "$installed" > "$scratch/$stage.registrations"
}
registrations unset env
registrations off env PI_MUSE_TETHER_NATIVE_SEARCH=0
registrations strict env PI_MUSE_TETHER_NATIVE_SEARCH=1 PI_MUSE_TETHER_STRICT=1
registrations on env PI_MUSE_TETHER_NATIVE_SEARCH=1
cmp "$scratch/unset.registrations" "$scratch/off.registrations"
cmp "$scratch/unset.registrations" "$scratch/strict.registrations"
printf 'Native search registration: unset/off/strict unchanged; on registers only two display renderers.\n'

# Use synthetic inventory on the official-client fixture path; no real login or client.
# Ember windows match the measured Muse Code 1.4.28 model/list response.
fixture="$repo/tests/fixtures/provider-catalog-window.json"
node -e 'const fs = require("node:fs"); const c = require(process.argv[1]); c.profileId = "fixture";
  c.models = [{...c.models[0], profileId:c.profileId, modelId:"muse-ember-1.1", displayLabel:"Muse Ember", contextLimit:1_007_997, outputLimit:128_000}];
  fs.writeFileSync(process.argv[2], JSON.stringify(c));' "$fixture" "$scratch/catalogue.json"
cp "$scratch/catalogue.json" "$scratch/data/muse/model-catalog/6d657461__p66697874757265.json"
live=(env PI_MUSE_TETHER_LIVE=1 CATALOG_ENTRY_REQUIRE_VENDOR_SEED=1 "CATALOG_ENTRY_FIXTURE=$scratch/catalogue.json" "CATALOG_ENTRY_CALLS=$scratch/calls")
list cold "${live[@]}"
[[ $(rows cold) == echo && ! -e "$scratch/calls" ]]
status=0
"${clean[@]}" "${live[@]}" "$pi" -ns -np -nc --no-mcp --no-session --no-tools -p \
  --model pi-muse-tether/muse-ember-1.1 --models pi-muse-tether/muse-ember-1.1 'Must not reach the vendor on an empty store.' \
  </dev/null >"$scratch/empty-print.stdout" 2>"$scratch/empty-print.stderr" || status=$?
[[ $status == 1 && ! -s "$scratch/empty-print.stdout" && ! -e "$scratch/calls" ]]
IFS= read -r hint < "$scratch/empty-print.stderr"
[[ "$hint" == 'Muse models not yet discovered:'* ]]
# Send a single RPC command through the installed entry and close stdin after
# observing its checked result. Stdout remains protocol, doctor uses stderr.
"${clean[@]}" "${live[@]}" node --input-type=module - "$pi" "$scratch" <<'JS'
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import assert from 'node:assert/strict';
import {writeFile} from 'node:fs/promises';
const [pi, scratch] = process.argv.slice(2);
const child=spawn(pi,['--offline','-nc','-ns','-np','--no-mcp','--mode','rpc','--model','pi-muse-tether/echo'],{stdio:['pipe','pipe','pipe']});
const exited=once(child,'close');
let err='', stdout='', pending='', outcome='';
child.stdout.on('data',chunk=>{
  stdout+=chunk; pending+=chunk;
  for(let end;(end=pending.indexOf('\n'))!==-1;){
    const line=pending.slice(0,end);pending=pending.slice(end+1);
    let event;try{event=JSON.parse(line);}catch{continue;}
    if(event.method==='notify' && (event.message?.includes('"outcome":') || event.message?.includes('Muse doctor could not complete'))){outcome=event.message;child.stdin.end();}
    if(event.method==='confirm' || event.type==='response' && !event.success)child.stdin.end();
  }
});
child.stderr.on('data',chunk=>{err+=chunk;if(err.includes('"outcome":')||err.includes('Muse doctor could not complete'))child.stdin.end();});
child.stdin.on('error',()=>{});
child.stdin.write(JSON.stringify({id:'smoke',type:'prompt',message:'/muse-doctor refresh'})+'\n');
const [code]=await exited;
await writeFile(`${scratch}/refresh.stderr`,err);
await writeFile(`${scratch}/refresh.stdout`,stdout);
assert.equal(code,0,err);
assert.match(outcome || err,/success \(updated; storage: committed\)/);
JS
list restored "${live[@]}"
[[ $(rows restored) == $'echo\nmuse-ember-1.1' ]]
cmp "$scratch/catalogue.json" "$scratch/data/muse/model-catalog/6d657461__p66697874757265.json"
[[ $(grep -Fc '"method": "model/list"' "$scratch/calls") == 1 ]]
[[ ! -e "$scratch/cache/pi-muse-tether/catalogue.json" ]]

# Installation is not proved by the picker alone. Cold print with a scoped
# model selection must actually reach the packaged tether and fixture host.
mkdir -p "$scratch/config/muse"
printf '%s\n' 'synthetic fixture; never read by adapter' > "$scratch/config/muse/auth.json"
"${clean[@]}" "${live[@]}" CATALOG_ENTRY_REQUIRE_VENDOR_SEED=0 \
  CATALOG_ENTRY_ADMISSION="$scratch/catalogue.json" PI_MUSE_TETHER_LEDGER_PATH="$scratch/print.ledger.jsonl" \
  "$pi" -ns -np -nc --no-mcp --no-session --no-tools -p --model pi-muse-tether/muse-ember-1.1 \
  --models pi-muse-tether/muse-ember-1.1 'Cold installed fixture.' </dev/null >"$scratch/print.stdout" 2>"$scratch/print.stderr"
grep -qx 'SYNTHETIC_LIFECYCLE_OK' "$scratch/print.stdout"
[[ $(grep -Fc '"type":"turn_admitted"' "$scratch/print.ledger.jsonl") == 1 ]]
if grep -Fq 'Muse models not yet discovered' "$scratch/print.stderr"; then exit 1; fi
