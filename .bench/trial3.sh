python3 ../.bench/draft/patch.py || exit 1
for kind in ${1:-chromium firefox webkit}; do echo "=== $kind"; timeout 600 node ../.bench/trial3.mjs $kind 2>&1 | tail -n 70; done
rm -rf test-results/pictures
