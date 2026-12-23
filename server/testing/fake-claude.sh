#!/bin/sh
# A stand-in for `claude` in tests: --version, install, auth status and auth login as 2.1.354 behaves without a
# terminal. What it is told and what it was given are files in $HOME/fake.
fake="$HOME/fake"
login="$HOME/.claude/.credentials.json"
helper=""
settings="$HOME/.claude/settings.json"
if [ "$1" = "--settings" ]; then helper="$2"; shift 2; fi
if [ "$1" = "--setting-sources" ]; then settings=/dev/null; shift 2; fi
grep -qs apiKeyHelper "$settings" && helper=settings
grep -qs CLAUDE_CODE_USE_BEDROCK "$settings" && CLAUDE_CODE_USE_BEDROCK=1
case "$1 $2" in
  "--version ") echo "9.9.9 (Claude Code)" ;;
  "install "*) mkdir -p "$HOME/.local/bin" && cp "$0" "$HOME/.local/bin/claude" && echo "$2" > "$fake/installed" ;;
  "auth status")
    if [ -n "$CLAUDE_CODE_USE_BEDROCK" ] || [ -f "$fake/managed-bedrock" ]; then echo '{"loggedIn":true,"authMethod":"third_party","apiProvider":"bedrock"}'
    elif [ -n "$ANTHROPIC_API_KEY" ]; then echo '{"loggedIn":true,"authMethod":"api_key","email":"someone@example.com"}'
    elif [ -n "$helper" ]; then echo '{"loggedIn":true,"authMethod":"api_key_helper","email":"someone@example.com"}'
    elif [ -n "$CLAUDE_CODE_OAUTH_TOKEN" ]; then echo '{"loggedIn":true,"authMethod":"oauth_token"}'
    elif [ -f "$login" ]; then echo '{"loggedIn":true,"authMethod":"claude.ai","email":"someone@example.com","orgName":"Private Org","subscriptionType":"max"}'
    else echo '{"loggedIn":false,"authMethod":"none"}'; exit 1; fi ;;
  "auth login")
    env > "$fake/login-env"
    echo $$ > "$fake/login-pid"
    [ -f "$fake/no-browser" ] || "$BROWSER" "https://claude.com/cai/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A1234%2Fcallback&state=STATE-SECRET"
    echo "Opening browser to sign in…"
    echo "If the browser didn't open, visit: https://claude.ai/oauth/authorize?z-PRINTED-SECRET"
    printf 'Paste code here if prompted > '
    if [ ! -c /dev/stdin ]; then # not /dev/null
      while read -r code; do
        case "$code" in
          good#code) echo ok > "$fake/answer"; break ;;
          *#*) echo wrong > "$fake/answer"; break ;;
          *) echo "That doesn't look like the full code. Copy all of it, including the # in the middle." ;;
        esac
      done
    fi
    while [ ! -f "$fake/answer" ]; do sleep 0.05; done
    if [ "$(cat "$fake/answer")" = ok ]; then mkdir -p "$HOME/.claude" && echo LOGIN-SECRET > "$login"; exit 0; fi
    echo "Couldn't log in: That code wasn't accepted. See https://claude.ai/x?state=STATE-SECRET"
    exit 1 ;;
  *) exit 2 ;;
esac
