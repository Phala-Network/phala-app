#!/bin/sh
# Ends the running copies of the Chat trial before its package is removed or
# replaced. Everybody's data stays.
case "${1:-}" in remove|upgrade|0|1) ;; *) exit 0 ;; esac
for process in /proc/[0-9]*; do
  case "$(readlink "$process/exe" 2>/dev/null)" in
    /usr/lib/phala-chat-trial/*) kill "${process#/proc/}" 2>/dev/null || : ;;
  esac
done
exit 0
