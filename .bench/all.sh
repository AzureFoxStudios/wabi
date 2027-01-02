mkdir -p test-results
echo "== unit"; bun test --isolate src/lib/windowing src/lib/detached*.test.ts 2>&1 | grep -vE "^\(pass\)|^$|^\[" | tail -20
echo "== check"; bun run check 2>&1 | tail -3
echo "== narrow"; node ../.bench/narrow.mjs chat > /dev/null
echo "== smokes"
WABI_SMOKE_SCREENSHOTS=$PWD/test-results/size node scripts/run-browser-checks.mjs panel-window-size-browser-smoke.mjs 2>&1 | tail -30
echo "== picture"; (cd .. && node scripts/changes.mjs picture thin-panel-windows 2>&1 | head -2; cp changes/next/thin-panel-windows.webp frontend/test-results/size/ )
rm -rf test-results/pictures
