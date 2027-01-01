#!/usr/bin/env bash
# operate.sh with a stand-in for the machines, which says what each case wants it to: above all
# wrong things, or nothing. rehearse/run.sh does the same with real ones. Needs jq.
#
#   operate.test.sh [operate.sh]
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
operate=$(realpath "${1:-$here/operate.sh}")
work=$(mktemp -d); trap 'rm -rf "$work"' EXIT
mkdir "$work/bin"; cd "$work"
# A machine is a file: role system timeline position, and the one it follows.
cat >bin/docker <<'END'
#!/usr/bin/env bash
host=$(grep -oE 'host=[a-c]{4}-' <<<"$*" | head -1); m=${host:5:1}
query=${*: -1}; [[ $query != -* && $* == *" -c "* ]] || query=$(cat)
read -r role system timeline at follows <"$m"
[ ! -e "$m.silent" ] || exit 2
[[ $query != *pg_is_in_recovery* || ! -e $m.says ]] || { cat "$m.says"; exit; }
put() { echo "$role $system $timeline $at $follows" >"$m"; }
case $query in
*pg_promote*) echo "$m" >>promoted; role=main timeline=$((timeline + 1)) follows=; put; echo t ;;
*"::pg_lsn <= "*) exit 2 ;;
*pg_stat_replication*) name=$(grep -oE "application_name = '[abc]" <<<"$query" | tail -c 2); read -r _ _ _ _ to <"$name"; [ "$to" = "$m" ] && yes=t no=1 || yes=f no=0; [[ $query == *bool_and* ]] && echo $yes || echo $no ;;
*"alter system"*) [ -e deaf ] || { follows=$(grep -oE 'main=host=[abc]' <<<"$*" | tail -c 2); put; } ;;
checkpoint) [ -z "$follows" ] || read -r _ _ timeline _ <"$follows"; put ;;
*"'standby' else 'main'"*) [ ! -e "$m.moves" ] || { at=0/$((${at#*/} + 1)); put; }; echo "$role $system $timeline $at" ;;
*pg_is_in_recovery*) [ "$role" = main ] && echo "f|$at" || echo "t|$at" ;;
*system_identifier*) echo "$system $timeline" ;;
*) exit 3 ;;
esac
END
echo '#!/usr/bin/env bash
[ "$4" != stop ] || { echo "${*: -1}" >>stopped; exit; }
jq -e --arg id "${*: -1}" ".[\$id] | values | {app_id: ., status: \"stopped\"}" platform.json' >bin/phala
echo '#!/usr/bin/env bash' >bin/sleep
chmod +x bin/*
export PATH="$work/bin:$PATH" OPERATOR_PASSWORD=x IMAGE=x POWER_TRIES=1 FOLLOW_TRIES=2
S=7000000000000000001
failed=0
# As before a switch: `a` was the main one.
scene() {
    rm -f ./*.silent ./*.says ./*.moves deaf promoted stopped
    echo "main $S 3 0/200 " >a; echo "standby $S 3 ${1:-0/80} a" >b; echo "standby $S 3 ${2:-0/80} a" >c
    jq -n '[["a", "aaaa.x.test"], ["b", "bbbb.y.test"], ["c", "cccc.z.test"]] | map({key: .[0], value: {cvm: "cvm-\(.[0])", address: .[1]}}) | from_entries' >machines.json
    jq 'map({key: .cvm, value: (.address | split(".")[0])}) | from_entries' machines.json >platform.json
    jq -n --arg s $S '{address: "aaaa-5432s.x.test:443", system: $s, timeline: 3}' >database.json
}
# expect <what> <who is promoted> <yes, or what it says when it stops> <command…>
expect() {
    local what=$1 who=$2 end=$3 said good=yes; shift 3
    if said=$("$operate" "$@" 2>&1 </dev/null); then [ "$end" = yes ] || good=; else [ "$end" != yes ] && [[ $said == *"$end"* ]] || good=; fi
    [ "$(cat promoted 2>/dev/null | tr -d '\n')" = "$who" ] || good=
    if [ -n "$good" ]; then echo "ok   $what"; else echo "FAIL $what. Promoted: $(cat promoted 2>/dev/null | tr -d '\n'). It said: $said"; failed=1; fi
}
scene 0/100 0/80; expect "the one that has more, though no machine can compare" b yes switch a
[ "$(jq -c . database.json)" = "{\"address\":\"bbbb-5432s.y.test:443\",\"system\":\"$S\",\"timeline\":4}" ] || { echo "FAIL the settings: $(cat database.json)"; failed=1; }
scene 0/80 0/100; expect "the other way round" c yes switch a
scene 9/FFFFFFFF A/0; expect "positions are numbers, not words" c yes switch a
scene; touch c.silent; expect "one does not answer" "" "c does not say" switch a
expect "unless it is given up" b yes switch a without c
for says in "" "standby" "standby $S 3 " "standby $S  0/90" "main $S 3 0/90" "standby 7000000000000000002 3 0/90" "standby $S 2 0/90" "standby $S 4 0/90"; do
    scene; echo "$says" >c.says; expect "one says \"$says\"" "" "Nothing was promoted" switch a
done
scene 0/80 0/100; echo "standby $S 3 reading" >b.says; expect "one does not know yet what it has" "" "not read its own disk to the end" switch a
scene; echo "main $S 3 reading" >a.says; expect "a main machine knows it" "" "does not say" settings a
# not_stopped: the platform was never asked to stop anything.
not_stopped() { if [ -e stopped ]; then echo "FAIL $(cat stopped) was stopped"; failed=1; fi; }
scene; jq '.a.cvm = "cvm-old"' machines.json >m; mv m machines.json; jq '."cvm-old" = "dddd"' platform.json >m; mv m platform.json
expect "the id in the list is that of another machine" "" "is the app dddd" switch a; not_stopped
scene; jq 'del(."cvm-a")' platform.json >m; mv m platform.json; expect "the platform does not know that machine" "" "does not say which app" switch a; not_stopped
scene; touch c.moves; expect "one is still reading" "" "still moving" switch a
scene; jq '.c.address = .b.address' machines.json >m; mv m machines.json; expect "two names for one machine" "" "three different" switch a
scene; jq 'del(.c)' machines.json >m; mv m machines.json; expect "a machine that is not in the list" "" "three different" switch a
scene; expect "another one is the main machine" "" "another main machine" switch b
scene; echo '{}' >database.json; expect "nobody knows which database it is" "" "does not say which" switch a
scene; expect "without whom" "" "no machine" switch a without
scene; touch deaf; expect "the other one does not follow" b "DOES NOT FOLLOW" switch a
rm deaf; expect "and does later" b yes follow c
scene; expect "all is well" "" yes status
scene; echo "standby $S 3 0/80 " >c; expect "a standby that follows nobody is not well" "" "not all is well" status
scene; touch a.silent; expect "nor is a main machine that does not answer" "" "not all is well" status
scene; touch c.silent; expect "settings of none are none" "" "does not say" settings c
exit $failed
