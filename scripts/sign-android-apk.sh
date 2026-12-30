#!/usr/bin/env bash
# Signs an Android app with Wabi's own key when it is there (scripts/make-android-key.sh), and says in any
# case which key the file carries. Fails when that is not the one everybody has on their phone.
#
#   scripts/sign-android-apk.sh IN.apk OUT.apk
#
# WABI_ANDROID_KEY (the key file as base64), WABI_ANDROID_KEY_PASSWORD, WABI_ANDROID_CERT_SHA256 (its fingerprint)
set -euo pipefail
umask 077
[ $# -eq 2 ] || { echo 'scripts/sign-android-apk.sh IN.apk OUT.apk' >&2; exit 64; }

apksigner=$(find "${ANDROID_HOME:-/usr/local/lib/android/sdk}/build-tools" -name apksigner | sort -V | tail -n 1)
if [ -n "${WABI_ANDROID_KEY:-}" ]; then
	key=$(mktemp)
	trap 'rm -f "$key"' EXIT
	openssl base64 -d -A <<< "$WABI_ANDROID_KEY" > "$key"
	"$apksigner" sign --ks "$key" --ks-type PKCS12 --ks-key-alias wabi --ks-pass env:WABI_ANDROID_KEY_PASSWORD --out "$2" "$1"
	kind="Wabi's own key"
else
	cp "$1" "$2"
	kind='a key of this one build: it installs over no other Wabi'
fi

carries=$("$apksigner" verify --print-certs "$2" | sed -n 's/^Signer #1 certificate SHA-256 digest: //p')
[ -n "$carries" ] || { echo "::error::$2 is not signed at all"; exit 1; }
words="Android app signed with $kind. Fingerprint: $carries"
echo "$words"
[ -z "${GITHUB_STEP_SUMMARY:-}" ] || echo "$words" >> "$GITHUB_STEP_SUMMARY"
if [ -n "${WABI_ANDROID_CERT_SHA256:-}" ] && [ "$carries" != "$WABI_ANDROID_CERT_SHA256" ]; then
	echo "::error::This app carries another key than the one on everybody's phone ($WABI_ANDROID_CERT_SHA256). It would not install over their Wabi."
	exit 1
fi
