#!/usr/bin/env bash
# Makes the one key that signs Wabi's Android app from now on, and gives GitHub a copy.
#
# The owner runs this once, on their own computer. No AI runs it. Android installs a new version only
# over one with the same key, so this key has to last as long as there is a Wabi for Android.
#
#   scripts/make-android-key.sh                       makes the key and gives it to GitHub
#   scripts/make-android-key.sh --only-files FOLDER   a key to throw away, for checks; GitHub hears nothing of it
#
# It never shows the key or its password. When it was cut off in the middle, just run it again.
set -euo pipefail
umask 077

repo=AzureFoxStudios/wabi
place=android-signing # the environment at GitHub that holds the key; only builds of main get into it
folder=$HOME/wabi-android-key
new=

say() { printf '%s\n' "$*"; }
stop() { say "$*" >&2; exit 1; }
trap '[ -z "$new" ] || rm -rf "$new"' EXIT

# The folder is there with everything in it, or not at all. The key itself is never on the disk without its password.
make_key() {
	new=$(mktemp -d "$1.XXXXXX")
	WABI_KEY_PASSWORD=$(openssl rand -hex 24)
	export WABI_KEY_PASSWORD
	{
		openssl req -x509 -newkey rsa:4096 -sha256 -days 10950 -subj /CN=Wabi \
			-keyout "$new/key.pem" -out "$new/certificate.pem" -passout env:WABI_KEY_PASSWORD &&
			openssl pkcs12 -export -name wabi -inkey "$new/key.pem" -in "$new/certificate.pem" \
				-out "$new/wabi-android.p12" -passin env:WABI_KEY_PASSWORD -passout env:WABI_KEY_PASSWORD
	} 2> "$new/log" || { cat "$new/log" >&2; stop 'openssl could not make the key. Nothing was kept.'; }
	printf %s "$WABI_KEY_PASSWORD" > "$new/password.txt"
	unset WABI_KEY_PASSWORD
	openssl x509 -in "$new/certificate.pem" -noout -fingerprint -sha256 | sed 's/.*=//; s/://g' | tr A-F a-f > "$new/fingerprint.txt"
	rm "$new/key.pem" "$new/log"
	mv "$new" "$1"
	new=
}

if [ "${1:-}" = --only-files ]; then
	[ $# -eq 2 ] || stop 'Which folder? scripts/make-android-key.sh --only-files FOLDER'
	[ ! -e "$2" ] || stop "$2 exists already."
	make_key "$2"
	exit
fi
[ $# -eq 0 ] || stop 'Only --only-files FOLDER is known.'

# What GitHub has there; nothing when there is no such thing.
at_github() {
	local answer
	if answer=$(gh api "$@" 2>&1); then say "$answer"; return; fi
	grep -q 'HTTP 404' <<< "$answer" || stop "GitHub could not be asked: $answer"
}
last_words() {
	say '' "Its fingerprint: $(cat "$folder/fingerprint.txt")" '' \
		"You need two copies of it: put the whole folder $folder on a stick or into your password manager now." \
		'Without it no new Wabi installs over an old one any more. Everybody would have to remove the app, and with it their sign-in and the keys of their private chats.'
}

[ -t 0 ] && [ -t 1 ] || stop 'The owner runs this, in a terminal of their own.'
for tool in openssl gh; do command -v "$tool" > /dev/null || stop "This computer has no $tool."; done
gh auth status --hostname github.com > /dev/null 2>&1 || stop 'Sign in at GitHub first: gh auth login'
admin=$(at_github "repos/$repo" --jq .permissions.admin)
[ "$admin" = true ] || stop "This account may not change the settings of $repo."

in_use=$(at_github "repos/$repo/actions/variables/WABI_ANDROID_CERT_SHA256" --jq .value)
held=$(at_github "repos/$repo/environments/$place/secrets" --jq '.secrets[].name')
if [ -n "$in_use" ]; then
	[ "$(cat "$folder/fingerprint.txt" 2> /dev/null)" = "$in_use" ] || stop "Wabi is signed with another key already ($in_use). With a second one nobody could update any more, so nothing was changed."
	say 'GitHub has this key already.'
	last_words
	exit
fi
if [ -e "$folder" ]; then
	say "There is a key in $folder, and GitHub does not have all of it yet."
	question='Give it to GitHub?'
else
	! grep -qx WABI_ANDROID_KEY <<< "$held" || stop 'GitHub holds a key that is not on this computer. Nothing was changed.'
	say "This makes the key that signs Wabi's Android app from now on. It is kept in $folder, readable for you alone, and GitHub gets a copy that only builds of main can use."
	question='Make it?'
fi
printf '%s Type yes: ' "$question"
read -r answer
[ "$answer" = yes ] || stop 'Nothing was done.'

[ -e "$folder" ] || make_key "$folder"
for file in wabi-android.p12 password.txt fingerprint.txt; do [ -s "$folder/$file" ] || stop "$folder/$file is missing. Nothing was given to GitHub."; done

# Closed for everybody but main before the key goes in.
gh api --silent -X PUT "repos/$repo/environments/$place" --input - <<< '{"deployment_branch_policy":{"protected_branches":false,"custom_branch_policies":true}}'
who_may() { at_github "repos/$repo/environments/$place/deployment-branch-policies" --jq '.branch_policies[].name'; }
[ -n "$(who_may)" ] || gh api --silent -X POST "repos/$repo/environments/$place/deployment-branch-policies" -f name=main -f type=branch
[ "$(who_may)" = main ] || stop "More than main could use the key: look at the environment $place in the settings of $repo. GitHub did not get it."

openssl base64 -A -in "$folder/wabi-android.p12" | gh secret set WABI_ANDROID_KEY --env "$place" --repo "$repo"
gh secret set WABI_ANDROID_KEY_PASSWORD --env "$place" --repo "$repo" < "$folder/password.txt"
gh variable set WABI_ANDROID_CERT_SHA256 --repo "$repo" --body "$(cat "$folder/fingerprint.txt")"
say '' 'Done. The next Android app that GitHub builds from main is signed with it.'
last_words
