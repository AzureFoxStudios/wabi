#!/usr/bin/env bash
# Tells everyone on a Wabi server, people and AIs, that it goes down for an update soon.
# Run it on the server's own machine, right before what stops the server:
#
#   scripts/going-down.sh 2 5      down in 2 minutes, back within 5 minutes after that.
#                                  Returns when the 2 minutes are over.
#   scripts/going-down.sh cancel   it does not happen after all
#
# The notice is gone once the server has started again, or at the time it named.
#
# It needs WABI_OPERATOR_SECRET, which opens the operator door (docs/SECURITY-MODEL.md,
# section 7): from the environment, or from the settings file named in WABI_ENV_FILE.
set -euo pipefail

usage() { sed -n '2,13s/^# \{0,1\}//p' "$0" >&2; exit 2; }
fail() { echo "$1" >&2; exit 1; }

# One value of a settings file, without quotes around it. The file is read, never run.
setting() {
  [ -n "${WABI_ENV_FILE:-}" ] || return 0
  [ -r "$WABI_ENV_FILE" ] || fail "Cannot read $WABI_ENV_FILE."
  sed -n "s/^[[:space:]]*\(export[[:space:]]\{1,\}\)\{0,1\}$1=//p" "$WABI_ENV_FILE" | tail -n 1 | sed "s/[[:space:]]*\$//; s/^\"\(.*\)\"\$/\1/; s/^'\(.*\)'\$/\1/"
}

minutes='^[0-9]{1,3}$'
case "$#:${1:-}" in
  1:cancel) request=DELETE; body= ;;
  2:*)
    [[ $1 =~ $minutes && $2 =~ $minutes ]] || usage
    lead=$((10#$1 * 60)); gap=$((10#$2 * 60))
    [ "$lead" -le 3600 ] && [ "$gap" -ge 60 ] && [ "$gap" -le 14400 ] || fail "At most 60 minutes ahead, and away for 1 to 240 minutes."
    request=POST; body="{\"inSeconds\":$lead,\"forSeconds\":$gap}" ;;
  *) usage ;;
esac

secret=${WABI_OPERATOR_SECRET:-$(setting WABI_OPERATOR_SECRET)}
port=${WABI_OPERATOR_PORT:-$(setting WABI_OPERATOR_PORT)}
[ -n "$secret" ] || fail "WABI_OPERATOR_SECRET is not set, so there is no operator door to knock on."

# The secret goes in over standard input: as an argument, every program here could read it.
escaped=${secret//\\/\\\\}; escaped=${escaped//\"/\\\"}
answer=$(printf 'header = "x-operator-secret: %s"\n' "$escaped" |
  curl --silent --show-error --max-time 10 --noproxy '*' --config - --request "$request" \
    --header 'content-type: application/json' ${body:+--data "$body"} \
    --write-out '\n%{http_code}' "http://127.0.0.1:${port:-3091}/api/operator/downtime") || fail "Nobody was told: the operator door on port ${port:-3091} does not answer."
code=${answer##*$'\n'}
case "$code" in
  200) ;;
  404) fail "Nobody was told: this server is too old to know this command." ;;
  *) fail "Nobody was told ($code): ${answer%$'\n'*}" ;;
esac

if [ "$request" = DELETE ]; then
  echo "Taken back: this server stays up."
  exit 0
fi
echo "Everyone was told: down in $((lead / 60)) minutes, back within $((gap / 60)) minutes after that."
sleep "$lead"
