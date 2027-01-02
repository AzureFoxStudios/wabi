mkdir -p test-results
(cd .. ; e=0
echo "== notes"; node scripts/changes.mjs check --base origin/main 2>&1 | tail -15
echo "== runtime"; python3 scripts/check-runtime-files.py 2>&1 | tail -4
echo "== private"; python3 scripts/security/private_details_check.py 2>&1 | tail -4
echo "== supply"; python3 scripts/security/supply_chain_check.py --root . --mode advisory 2>&1 | tail -4
echo "== pins"; python3 scripts/security/pin_actions.py --check 2>&1 | tail -2
echo "== tests"; python3 -m unittest discover -s scripts/tests -p "test_*.py" 2>&1 | grep -E "^(FAIL|ERROR|Ran|OK|FAILED)" )
echo "== narrow"; node ../.bench/narrow.mjs chat > /dev/null
echo "== unit"; bun test --isolate src/lib 2>&1 | grep -vE "^\(pass\)|^$|^\[" | tail -12
echo "== build"; STATIC_BUILD=1 npm run build 2>&1 | tail -4; node scripts/check-first-visit.mjs 2>&1 | tail -12
rm -rf test-results/pictures; mkdir -p /opt/keep 2>/dev/null; rm -f test-results/lag/*.trace.json test-results/lag/*.cpuprofile
