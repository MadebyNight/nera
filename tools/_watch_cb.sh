#!/usr/bin/env bash
H1=term_4fff39f6-976e-4c5b-8914-d3b2c5088bf0
H2=term_eeb8b742-cdb6-4f68-8194-6a741cbfb224
H3=term_92e2fef4-aa67-4541-abf8-681af46b9c68
declare -A seen
while true; do
  for h in "$H1" "$H2" "$H3"; do
    out=$(orca terminal read --terminal "$h" --limit 8 2>/dev/null | tail -8)
    if printf "%s" "$out" | grep -qiE "api error|upstream|overloaded|stream error|request failed|connection reset|429 |502 |503 |rate limit|interrupted|Error:"; then
      key=$(printf "%s" "$out" | md5sum | cut -d" " -f1)
      if [ "${seen[$h]}" != "$key" ]; then
        seen[$h]="$key"
        echo "ALERT $h"
        printf "%s\n" "$out"
      fi
    fi
  done
  sleep 20
done
