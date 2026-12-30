#!/usr/bin/env bash
# Makes the one key that signs Wabi's Android app from now on, and gives GitHub a copy.
#
# The owner runs this once, on their own computer. No AI runs it. Android installs a new version only
# over one with the same key, so this key has to last as long as there is a Wabi for Android.
#
#   scripts/make-android-key.sh                       makes the key and gives it to GitHub
#   scripts/make-android-key.sh --only-files FOLDER   a key to throw away, for checks; GitHub hears nothing of it
#
# It never shows the key or its password. When it was cut off in the middle, or GitHub has lost something
# of it, just run it again: it goes on with the same key.
set -euo pipefail
umask 077

repo=AzureFoxStudios/wabi
place=android-signing # the environment at GitHub that holds the key; only builds of main get into it
folder=$HOME/wabi-android-key
new= unfinished=

say() { printf '%s\n' "$@"; }
stop() { say "$@" >&2; exit 1; }
at_the_end() {
	[ -z "$new" ] || rm -rf "$new"
	[ -z "$unfinished" ] || say '' "Not finished. The key is in $folder: keep that folder. Run this again, it goes on with the same key." >&2
}
trap at_the_end EXIT

# The folder is there with everything in it, or not at all. The key itself is never on the disk without its password.
make_key() { # FOLDER, and the name the key carries
	new=$(mktemp -d "$1.XXXXXX")
	WABI_KEY_PASSWORD=$(openssl rand -hex 24)
	export WABI_KEY_PASSWORD
	{
		openssl req -x509 -newkey rsa:4096 -sha256 -days 10950 -subj "/CN=$2" \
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
	make_key "$2" 'a key to throw away'
	exit
fi
[ $# -eq 0 ] || stop 'Only --only-files FOLDER is known.'

# What GitHub has there; nothing when there is no such thing.
at_github() {
	local answer
	if answer=$(gh api "$@" 2>&1); then say "$answer"; return; fi
	grep -q 'HTTP 404' <<< "$answer" || stop "GitHub could not be asked: $answer"
}
# Whose builds get at the key there. 'branch main' and nothing else is right; no answer means anybody's.
who_may() {
	local chosen
	chosen=$(at_github "repos/$repo/environments/$place" --jq .deployment_branch_policy.custom_branch_policies) || return
	[ "$chosen" != true ] || at_github "repos/$repo/environments/$place/deployment-branch-policies" --jq '.branch_policies[] | .type + " " + .name'
}
two_copies() {
	say '' "You need two copies of the key: put the whole folder $folder on a stick or into your password manager now." \
		'The one at GitHub does not count, nobody gets it back from there.' \
		"Show it to nobody: with that folder anybody can make an app that installs over people's Wabi." \
		'Without the key no new Wabi installs over an old one any more. Everybody would have to remove the app, and with it their sign-in and the keys of their private chats.'
}

[ -t 0 ] && [ -t 1 ] || stop 'The owner runs this, in a terminal of their own.'
for tool in openssl gh; do command -v "$tool" > /dev/null || stop "This computer has no $tool."; done
gh auth token --hostname github.com > /dev/null 2>&1 || stop 'Sign in at GitHub first: gh auth login'
admin=$(at_github "repos/$repo" --jq .permissions.admin)
[ "$admin" = true ] || stop "This account may not change the settings of $repo."

# The fingerprint goes there last. Without it no app was ever signed with what else lies there. It belongs to
# the repository and not to the environment, so that a build notices when the environment gets lost.
in_use=$(at_github "repos/$repo/actions/variables/WABI_ANDROID_CERT_SHA256" --jq .value)
held=$(at_github "repos/$repo/environments/$place/secrets" --jq '.secrets[].name')
allowed=$(who_may)

if [ -e "$folder" ]; then
	for file in wabi-android.p12 password.txt certificate.pem fingerprint.txt; do
		[ -s "$folder/$file" ] || stop "$folder/$file is missing. Nothing was changed. Put your second copy of the folder there and run this again."
	done
	[[ $(openssl x509 -in "$folder/certificate.pem" -noout -subject) != *'throw away'* ]] || stop "The key in $folder was made for a check and is not the real one. Nothing was changed."
fi
if [ -n "$in_use" ] && [ "$(cat "$folder/fingerprint.txt" 2> /dev/null)" != "$in_use" ]; then
	stop "Wabi is signed with another key already ($in_use). With a second one nobody could update any more, so nothing was changed." \
		"If you have a copy of that key, put its folder at $folder and run this again."
fi

lost=
grep -qx WABI_ANDROID_KEY <<< "$held" || lost+=', the key'
grep -qx WABI_ANDROID_KEY_PASSWORD <<< "$held" || lost+=', its password'
[ "$allowed" = 'branch main' ] || lost+=', the rule that only main gets in'
if [ -n "$in_use" ] && [ -z "$lost" ]; then
	say 'GitHub has this key already.' "Its fingerprint: $in_use"
	two_copies
	exit
elif [ -n "$in_use" ]; then
	say "Wabi is signed with the key in $folder, but GitHub has lost something of it: ${lost#, }."
	question='Give it back to GitHub?'
elif [ -e "$folder" ]; then
	say "There is a key in $folder, and GitHub does not have all of it yet."
	! grep -qx WABI_ANDROID_KEY <<< "$held" || say 'A key lies there already, maybe one of another computer. No app was signed with it yet. This one takes its place.'
	question='Give it to GitHub?'
else
	! grep -qx WABI_ANDROID_KEY <<< "$held" || stop 'GitHub holds a key that was made on another computer. Run this there to finish it. Nothing was changed.'
	say "This makes the key that signs Wabi's Android app from now on. It is kept in $folder, where only you and the programs you start can read it, and GitHub gets a copy that only builds of main can use." \
		'So whoever may put something on main can get at it: look first who that is.'
	question='Make it?'
fi
printf '%s Type yes: ' "$question"
read -r answer
[ "$answer" = yes ] || stop 'Nothing was done.'

if [ ! -e "$folder" ]; then
	make_key "$folder" Wabi
	say '' "The key is made and lies in $folder. Now GitHub gets its copy."
fi
unfinished=yes

# Closed for everybody but main before the key goes in.
if [ "$allowed" != 'branch main' ]; then
	gh api --silent -X PUT "repos/$repo/environments/$place" --input - <<< '{"deployment_branch_policy":{"protected_branches":false,"custom_branch_policies":true}}'
	allowed=$(who_may)
	[ -n "$allowed" ] || gh api --silent -X POST "repos/$repo/environments/$place/deployment-branch-policies" -f name=main -f type=branch
	allowed=$(who_may)
	[ "$allowed" = 'branch main' ] || stop "Others than main could use the key: look at the environment $place in the settings of $repo. GitHub did not get it."
fi

gh secret set WABI_ANDROID_KEY_PASSWORD --env "$place" --repo "$repo" < "$folder/password.txt"
openssl base64 -A -in "$folder/wabi-android.p12" | gh secret set WABI_ANDROID_KEY --env "$place" --repo "$repo"
gh variable set WABI_ANDROID_CERT_SHA256 --repo "$repo" --body "$(cat "$folder/fingerprint.txt")"
unfinished=
say '' 'Done. The next Android app that GitHub builds from main is signed with it.' "Its fingerprint: $(cat "$folder/fingerprint.txt")"
two_copies
