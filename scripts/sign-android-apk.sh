#!/usr/bin/env bash
# Signs an Android app with the key that lasts, once GitHub has it (scripts/make-android-key.sh), and says in
# any case which key the file carries. Fails when that is not the one everybody has on their phone.
#
#   scripts/sign-android-apk.sh IN.apk OUT.apk
#
# WABI_ANDROID_KEY (the key file as base64), WABI_ANDROID_KEY_PASSWORD, WABI_ANDROID_CERT_SHA256 (its fingerprint)
set -euo pipefail
umask 077
[ $# -eq 2 ] || { echo 'scripts/sign-android-apk.sh IN.apk OUT.apk' >&2; exit 64; }

apksigner=$(find "${ANDROID_HOME:-/usr/local/lib/android/sdk}/build-tools" -name apksigner | sort -V | tail -n 1)
wanted=${WABI_ANDROID_CERT_SHA256:-}
if [ -z "$wanted" ] && [ -z "${WABI_ANDROID_KEY:-}" ]; then
	cp "$1" "$2"
	kind='a key of this one build: it installs over no other Wabi'
elif [ -z "$wanted" ] || [ -z "${WABI_ANDROID_KEY:-}" ] || [ -z "${WABI_ANDROID_KEY_PASSWORD:-}" ]; then
	# Rather no new file for a while than one that does not install over the last.
	echo '::error::GitHub has only a part of what signs the Android app. The owner gives it the rest with scripts/make-android-key.sh.'
	exit 1
else
	key=$(mktemp)
	trap 'rm -f "$key"' EXIT
	openssl base64 -d -A <<< "$WABI_ANDROID_KEY" > "$key"
	"$apksigner" sign --ks "$key" --ks-type PKCS12 --ks-key-alias wabi --ks-pass env:WABI_ANDROID_KEY_PASSWORD --out "$2" "$1"
	kind='the key it was given'
fi

# "Signer #1 certificate SHA-256 digest: ..." from the older tools. From build tools 37 on "V2 Signer: certificate SHA-256
# digest: ..." and the same for V3: one line for each way in which the file is signed.
carries=$("$apksigner" verify --print-certs "$2" | sed -n 's/^.*Signer.* certificate SHA-256 digest: //p' | sort -u)
[ -n "$carries" ] || { echo "::error::$2 is not signed at all"; exit 1; }
words="Android app signed with $kind. Fingerprint: $carries"
echo "$words"
[ -z "${GITHUB_STEP_SUMMARY:-}" ] || echo "$words" >> "$GITHUB_STEP_SUMMARY"
if [ -n "$wanted" ] && [ "$carries" != "$wanted" ]; then
	echo "::error::This app carries another key than the one on everybody's phone ($wanted). It would not install over their Wabi."
	exit 1
fi
