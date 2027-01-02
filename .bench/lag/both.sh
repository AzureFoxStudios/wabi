# [what]: the built page (numbers), then the loose one (names in the profile)
mkdir -p test-results
if [ "${1:-all}" != profile ]; then
echo "== build"; STATIC_BUILD=1 npm run build 2>&1 | tail -2
echo "== numbers"; OWN_PAGE=1 WABI_SMOKE_SERVER_BINARY=$PWD/../.bench/server-own-page.mjs node ../.bench/lag/chromium.mjs 4 3 2>&1 | tail -n 40
cp test-results/lag/numbers.json test-results/lag/built.json; fi
if [ "${1:-all}" != numbers ]; then echo "== profile"; node ../.bench/lag/chromium.mjs 4 1 profile 2>&1 | tail -n 330; fi
rm -f test-results/lag/*.trace.json test-results/lag/*.cpuprofile; rm -rf test-results/pictures
